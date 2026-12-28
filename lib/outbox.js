// Mensajes que Claude propone enviar. Ninguno sale sin que lo confirmes TÚ desde tu propio chat de WhatsApp:
// la app te enseña el destinatario y el texto completo, y espera a que respondas "sí" o "no".
// La confirmación la comprueba la app, no Claude: aunque un mensaje de alguien lo engañara, no podría enviar nada.
const crypto = require('crypto');

const TTL_MS = 30 * 60 * 1000;
const EXPIRED_NOTICE_MS = 2 * 60 * 60 * 1000;
const MAX_PENDING = 5;
const MAX_PER_HOUR = 30;
const MAX_HISTORY = 20;
const MAX_TEXT = 2000;

const YES_RE = /^(?:si|enviar|envialo)(?:\s+(\d{1,2}))?$/;
const NO_RE = /^(?:no|cancelar|descartar)(?:\s+(\d{1,2}))?$/;

// "Sí.", "SI 2", "envíalo" -> texto simple para comparar
function simplify(text) {
    return String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[.!¡]/g, '').replace(/\s+/g, ' ').trim();
}

// notify(texto): escribe en tu propio chat. deliver(chatId, texto): envía al destinatario.
module.exports = function createOutbox({ store, notify, deliver, isEnabled, now = Date.now }) {
    const drafts = () => {
        if (!store.data.mcp) store.data.mcp = {};
        if (!Array.isArray(store.data.mcp.drafts)) store.data.mcp.drafts = [];
        return store.data.mcp.drafts;
    };

    // Al terminar (enviado, descartado...) se borra el texto: ya no hace falta guardarlo
    function close(draft, status) {
        draft.status = status;
        draft.closedAt = now();
        delete draft.text;
        store.save();
    }

    function pending() {
        for (const d of drafts()) if (d.status === 'pendiente' && d.expires <= now()) close(d, 'caducado');
        return drafts().filter(d => d.status === 'pendiente');
    }

    function trim() {
        const closed = drafts().filter(d => d.status !== 'pendiente' && d.status !== 'enviando');
        const drop = new Set(closed.slice(0, Math.max(0, closed.length - MAX_HISTORY)));
        if (drop.size) store.data.mcp.drafts = drafts().filter(d => !drop.has(d));
    }

    const view = (d) => ({ id: d.id, para: d.name, estado: d.status });

    async function propose({ chatId, name, detail, text }) {
        const waiting = pending();
        if (waiting.length >= MAX_PENDING) {
            return { error: `Ya hay ${MAX_PENDING} mensajes esperando la confirmación del usuario. Que los confirme o descarte antes de preparar más.` };
        }
        if (drafts().filter(d => d.createdAt > now() - 3600000).length >= MAX_PER_HOUR) {
            return { error: 'Se han preparado demasiados mensajes en la última hora. Inténtalo más tarde.' };
        }
        let n = 1;
        while (waiting.some(d => d.n === n)) n++;
        const draft = { id: crypto.randomUUID().slice(0, 13), n, chatId, name, text, status: 'pendiente', createdAt: now(), expires: now() + TTL_MS };
        drafts().push(draft);
        trim();
        store.save();
        const num = n > 1 || waiting.length > 0 ? ` ${n}` : '';
        try {
            await notify(`*Claude quiere enviar este mensaje*\nPara: *${name}* (${detail})\n\n${text}\n\n`
                + `Responde *sí${num}* para enviarlo o *no${num}* para descartarlo. Caduca en 30 minutos.`);
        } catch (e) {
            close(draft, 'error');
            throw e;
        }
        return view(draft);
    }

    // Respuesta escrita por ti en tu propio chat. Devuelve true si era para un mensaje pendiente.
    async function handleReply(body, sentAtMs) {
        const answer = simplify(body);
        const yes = YES_RE.exec(answer);
        const no = yes ? null : NO_RE.exec(answer);
        if (!yes && !no) return false;

        const wanted = Number((yes || no)[1]) || null;
        // Una respuesta anterior al borrador no puede confirmarlo (los relojes pueden diferir unos segundos)
        const waiting = pending().filter(d => d.createdAt <= sentAtMs + 5000);
        if (waiting.length === 0) {
            const expired = yes && drafts().some(d => d.status === 'caducado' && d.closedAt > now() - EXPIRED_NOTICE_MS && !d.told && (d.told = true));
            if (!expired) return false;
            store.save();
            await notify('Ese mensaje ha caducado y no se ha enviado. Pídeselo otra vez a Claude.');
            return true;
        }
        if (!wanted && waiting.length > 1) {
            await notify(`*Hay ${waiting.length} mensajes esperando.* Responde con su número:\n`
                + waiting.map(d => `- *${yes ? 'sí' : 'no'} ${d.n}*: para ${d.name}`).join('\n'));
            return true;
        }
        const draft = wanted ? waiting.find(d => d.n === wanted) : waiting[0];
        if (!draft) {
            await notify(`No hay ningún mensaje pendiente con el número ${wanted}.`);
            return true;
        }
        if (no) {
            close(draft, 'descartado');
            await notify(`Mensaje para *${draft.name}* descartado.`);
            return true;
        }
        if (!isEnabled()) {
            close(draft, 'descartado');
            await notify('El envío de mensajes desde Claude está desactivado en el panel. No se ha enviado.');
            return true;
        }

        // Se marca antes de enviar: así dos "sí" seguidos nunca lo mandan dos veces
        const text = draft.text;
        draft.status = 'enviando';
        store.save();
        try {
            await deliver(draft.chatId, text);
        } catch (e) {
            console.error('Claude: no se pudo enviar el mensaje confirmado:', e.message || e);
            close(draft, 'error');
            await notify(`No se pudo enviar el mensaje a *${draft.name}*. Comprueba el chat antes de repetirlo.`);
            return true;
        }
        close(draft, 'enviado');
        console.log('Claude: mensaje enviado tras tu confirmación.');
        await notify(`Mensaje enviado a *${draft.name}*.`);
        return true;
    }

    // Al cambiar de cuenta de WhatsApp: lo pendiente era para los contactos de la anterior
    function discardAll() {
        for (const d of pending()) close(d, 'descartado');
    }

    function status(id) {
        pending();
        const draft = drafts().find(d => d.id === String(id).trim());
        return draft ? view(draft) : null;
    }

    return { propose, handleReply, status, discardAll, MAX_TEXT };
};
