// Mensajes que un asistente (Claude, ChatGPT...) propone enviar. Van en dos pasos: preparar y confirmar.
// Se confirma de una de estas dos formas, según el ajuste del panel:
// - 'chat': en la propia conversación. El asistente te enseña destinatario y texto y, si dices que sí, llama a una
//   herramienta aparte repitiendo ambos. La app comprueba que coinciden, pero quien pregunta es el asistente.
// - 'whatsapp': respondiendo "sí" en tu propio chat de WhatsApp. Lo comprueba la app: es la forma más estricta.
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

// Mismo texto aunque el asistente cambie espacios o saltos de línea al repetirlo
const sameText = (a, b) => String(a).normalize('NFC').replace(/\s+/g, ' ').trim() === String(b).normalize('NFC').replace(/\s+/g, ' ').trim();

// notify(texto): escribe en tu propio chat. deliver(chatId, texto): envía al destinatario. getMode(): 'chat' | 'whatsapp' | 'off'
module.exports = function createOutbox({ store, notify, deliver, getMode, now = Date.now }) {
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

    // Se marca antes de enviar: así dos confirmaciones seguidas nunca lo mandan dos veces
    async function send(draft) {
        const text = draft.text;
        draft.status = 'enviando';
        store.save();
        try {
            await deliver(draft.chatId, text);
        } catch (e) {
            console.error('Asistente: no se pudo enviar el mensaje confirmado:', e.message || e);
            close(draft, 'error');
            return false;
        }
        close(draft, 'enviado');
        console.log(`Asistente: mensaje enviado tras tu confirmación (${draft.via === 'chat' ? `en ${draft.app}` : 'en WhatsApp'}).`);
        return true;
    }

    async function propose({ chatId, name, detail, text, app = 'Claude', grantId = null }) {
        const via = getMode();
        const waiting = pending();
        if (waiting.length >= MAX_PENDING) {
            return { error: `Ya hay ${MAX_PENDING} mensajes esperando la confirmación del usuario. Que los confirme o descarte antes de preparar más.` };
        }
        if (drafts().filter(d => d.createdAt > now() - 3600000).length >= MAX_PER_HOUR) {
            return { error: 'Se han preparado demasiados mensajes en la última hora. Inténtalo más tarde.' };
        }
        let n = 1;
        while (waiting.some(d => d.n === n)) n++;
        const draft = { id: crypto.randomUUID().slice(0, 13), n, chatId, name, detail, text, app, grantId, via, status: 'pendiente', createdAt: now(), expires: now() + TTL_MS };
        drafts().push(draft);
        trim();
        store.save();
        if (via === 'chat') return { ...view(draft), numero: detail, texto: text };
        const num = n > 1 || waiting.length > 0 ? ` ${n}` : '';
        try {
            await notify(`*${app} quiere enviar este mensaje*\nPara: *${name}* (${detail})\n\n${text}\n\n`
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
        const waiting = pending().filter(d => d.via !== 'chat' && d.createdAt <= sentAtMs + 5000);
        if (waiting.length === 0) {
            const expired = yes && drafts().some(d => d.status === 'caducado' && d.via !== 'chat' && d.closedAt > now() - EXPIRED_NOTICE_MS && !d.told && (d.told = true));
            if (!expired) return false;
            store.save();
            await notify('Ese mensaje ha caducado y no se ha enviado. Pídeselo otra vez a tu asistente.');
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
        if (getMode() === 'off') {
            close(draft, 'descartado');
            await notify('El envío de mensajes desde los asistentes está desactivado en el panel. No se ha enviado.');
            return true;
        }

        await notify(await send(draft)
            ? `Mensaje enviado a *${draft.name}*.`
            : `No se pudo enviar el mensaje a *${draft.name}*. Comprueba el chat antes de repetirlo.`);
        return true;
    }

    // Confirmado en la conversación con el asistente. Tiene que repetir a quién y qué: es lo que el usuario acaba de ver.
    async function confirmInChat({ id, name, text, grantId = null }) {
        const draft = pending().find(d => d.id === String(id).trim());
        const mode = getMode();
        if (mode === 'off') return { error: 'El usuario tiene desactivado el envío de mensajes en el panel de WA Automator.' };
        if (!draft || (draft.grantId || null) !== grantId) {
            const old = drafts().find(d => d.id === String(id).trim());
            if (old && old.status === 'enviado') return { error: 'Ese mensaje ya se envió. No lo repitas.' };
            return { error: 'Ese mensaje no existe, ya se resolvió o ha caducado (30 minutos). Vuelve a usar preparar_mensaje y enséñaselo otra vez al usuario.' };
        }
        if (draft.via !== 'chat' || mode !== 'chat') return { error: 'Este mensaje se confirma respondiendo "sí" en el propio chat de WhatsApp del usuario, no desde aquí.' };
        if (!sameText(name, draft.name) || !sameText(text, draft.text)) {
            return { error: 'El destinatario o el texto no coinciden con lo que se preparó. Si hay cambios, usa preparar_mensaje con el texto nuevo y pide otra vez el visto bueno.' };
        }
        if (!(await send(draft))) return { error: 'WhatsApp no pudo enviar el mensaje. Puede que haya salido: comprueba el chat con leer_chat antes de repetirlo.' };
        return view(draft);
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

    return { propose, handleReply, confirmInChat, status, discardAll, MAX_TEXT };
};
