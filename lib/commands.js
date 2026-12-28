// Comandos que escribes en tu propio chat de WhatsApp: /resumen, /tareas, /ocupado iglesia 2h...
// Aquí solo se interpreta el texto; lo que hace cada comando está en index.js.
const { normalizeText } = require('./dedupe');

// Nombre del comando -> nombre interno. Se aceptan variantes sin tilde y en inglés básico.
const COMMANDS = {
    ayuda: 'ayuda', help: 'ayuda', comandos: 'ayuda',
    resumen: 'resumen', novedades: 'resumen',
    tareas: 'tareas', extraer: 'tareas',
    pendientes: 'pendientes', lista: 'pendientes',
    ocupado: 'ocupado', ocupada: 'ocupado',
    libre: 'libre', disponible: 'libre', fin: 'libre',
    estado: 'estado', status: 'estado',
};

// "/Resumen completo" -> { name: 'resumen', args: 'completo' }; null si no es un comando conocido
function parseCommand(text) {
    const match = /^\s*\/([^\s/]+)\s*([\s\S]*)$/.exec(String(text || ''));
    if (!match) return null;
    const name = COMMANDS[normalizeText(match[1])];
    return name ? { name, args: match[2].trim() } : null;
}

function isCommandText(text) {
    return parseCommand(text) !== null;
}

// Motivos del modo ocupado: palabras que se reconocen para cada uno
const REASON_WORDS = [
    ['trabajo', ['trabajo', 'en el trabajo', 'trabajando', 'oficina', 'en la oficina']],
    ['iglesia', ['iglesia', 'en la iglesia', 'culto', 'en el culto', 'misa']],
    ['reunion', ['reunion', 'en una reunion', 'en reunion', 'reunido']],
    ['conduciendo', ['conduciendo', 'manejando', 'en el coche', 'en el carro']],
    ['descansando', ['descansando', 'durmiendo', 'dormido']],
    ['ocupado', ['', 'ocupado', 'ocupada']],
];

// Duraciones escritas con palabras -> con números, para entenderlas igual que "90 min"
const NUMBER_WORDS = { un: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8 };
function wordsToMinutes(text) {
    return text
        .replace(/\b(un|una|dos|tres|cuatro|cinco|seis|siete|ocho)(?=\s+(?:horas?|minutos?)\b)/gi, w => NUMBER_WORDS[w.toLowerCase()])
        .replace(/\b(?:1\s+)?hora\s+y\s+media\b/gi, '90 min')
        .replace(/\b(\d+)\s*(?:h|horas)\s+y\s+media\b/gi, (_, h) => `${Number(h) * 60 + 30} min`)
        .replace(/\b(?:1\s+)?hora\s+y\s+cuarto\b/gi, '75 min')
        .replace(/\btres\s+cuartos\s+de\s+hora\b/gi, '45 min')
        .replace(/\b(?:un\s+)?cuarto\s+de\s+hora\b/gi, '15 min')
        .replace(/\bmedia\s+hora\b/gi, '30 min');
}

// Minutos que faltan hasta una hora del reloj, o null si no es una hora válida.
// Sin decir mañana o tarde se entiende la próxima: a las 15:00, "hasta las 6" son las 18:00.
function minutesUntil(hourText, minuteText, period, now) {
    let hour = Number(hourText);
    const minute = Number(minuteText || 0);
    if (hour > 24 || minute > 59) return null;
    if (hour === 24) hour = 0;

    let hours;
    if (/^(tarde|noche|pm)$/i.test(period || '') && hour <= 12) {
        // "las 12 de la noche" es medianoche; "las 12 de la tarde", mediodía
        hours = [hour === 12 ? (/noche/i.test(period) ? 0 : 12) : hour + 12];
    } else if (/^(mañana|madrugada|am)$/i.test(period || '')) {
        hours = [hour === 12 ? (/madrugada|am/i.test(period) ? 0 : 12) : hour];
    } else if (hour >= 1 && hour <= 12 && !hourText.startsWith('0')) {
        hours = [hour % 12, hour % 12 + 12];
    } else {
        hours = [hour]; // 18:00, 08:00: ya es formato de 24 horas
    }
    return Math.min(...hours.map(h => {
        const target = new Date(now);
        target.setHours(h, minute, 0, 0);
        if (target <= now) target.setDate(target.getDate() + 1);
        return Math.round((target - now) / 60000);
    }));
}

// Duración: 2h, 2 h, 2 horas, 1h30, 1h 30m, 45m, media hora, hora y media, "hasta las 13:00", "hasta las 6 de la tarde"
function extractDuration(text, now = new Date()) {
    let rest = ` ${wordsToMinutes(String(text))} `;
    let minutes;

    const until = /\s(?:hasta\s+las?\s+)(\d{1,2})(?:[:.](\d{2}))?\s*(?:h\b|horas\b)?\s*(?:(?:de|por)\s+la\s+(mañana|madrugada|tarde|noche)(?=\s)|([ap]m)\b)?/i.exec(rest);
    if (until) {
        minutes = minutesUntil(until[1], until[2], until[3] || until[4], now);
        if (minutes === null) return { invalidTime: true, rest: '' };
        rest = rest.slice(0, until.index) + ' ' + rest.slice(until.index + until[0].length);
    } else {
        const hm = /\s(\d+)\s*(?:h|hr|hrs|hora|horas)(?=\d|\b)\s*(?:y\s+)?(?:(\d+)\s*(?:m|min|mins|minuto|minutos)?\b)?/i.exec(rest);
        const m = /\s(\d+)\s*(?:m|min|mins|minuto|minutos)\b/i.exec(rest);
        if (hm) {
            minutes = Number(hm[1]) * 60 + Number(hm[2] || 0);
            rest = rest.slice(0, hm.index) + ' ' + rest.slice(hm.index + hm[0].length);
        } else if (m) {
            minutes = Number(m[1]);
            rest = rest.slice(0, m.index) + ' ' + rest.slice(m.index + m[0].length);
        }
    }
    // Palabras de unión que sobran: "durante", "por", "unas"
    rest = rest.replace(/\s(durante|por|unas?|un|de)\s*$/i, ' ').replace(/^\s*(durante|por)\s/i, ' ');
    return { minutes, rest: rest.replace(/\s+/g, ' ').trim() };
}

// "/ocupado iglesia 2h" -> { reason: 'iglesia', customText: '', durationMinutes: 120 }
// "/ocupado en el gimnasio 45m" -> { reason: 'otro', customText: 'en el gimnasio', durationMinutes: 45 }
function parseBusyArgs(args, now = new Date()) {
    const { minutes, rest, invalidTime } = extractDuration(args, now);
    if (invalidTime) return { error: 'No entiendo esa hora. Escríbela así: hasta las 18:00' };
    const key = normalizeText(rest);
    let reason = 'otro';
    for (const [name, words] of REASON_WORDS) {
        if (words.includes(key)) { reason = name; break; }
    }
    const result = { reason, customText: reason === 'otro' ? rest.slice(0, 60) : '' };
    if (minutes !== undefined) {
        if (minutes < 1 || minutes > 24 * 60) return { error: 'La duración debe estar entre 1 minuto y 24 horas.' };
        result.durationMinutes = minutes;
    }
    return result;
}

const HELP_TEXT = [
    '*Comandos* (escríbelos en este chat):',
    '',
    '/resumen: novedades importantes desde el último resumen',
    '/resumen completo: los últimos 2 días',
    '/tareas: busca tareas nuevas en tus chats',
    '/tareas completo: vuelve a mirar los últimos 7 días',
    '/pendientes: tu lista de tareas pendientes',
    '/ocupado: activa el modo ocupado. Ejemplos:',
    '   /ocupado iglesia 2h',
    '   /ocupado trabajo hasta las 18:00',
    '   /ocupado en el gimnasio 45m',
    '/libre: desactiva el modo ocupado',
    '/estado: cómo está la app ahora',
    '/ayuda: esta lista',
    '',
    'Notas de voz: reenvía (o graba) un audio de hasta 2 minutos en este chat y te llega su transcripción.',
].join('\n');

module.exports = { parseCommand, isCommandText, parseBusyArgs, HELP_TEXT };
