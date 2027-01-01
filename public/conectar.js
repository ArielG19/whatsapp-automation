const requestId = new URLSearchParams(window.location.search).get('solicitud') || '';
const requestUrl = `/api/mcp/request/${encodeURIComponent(requestId)}`;
const lead = document.getElementById('connect-lead');
const loginForm = document.getElementById('connect-login');
const loginButton = document.getElementById('login-button');
const consent = document.getElementById('connect-consent');
const errorBox = document.getElementById('connect-error');
const buttons = [document.getElementById('btn-allow'), document.getElementById('btn-deny')];

const post = (url, body) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-WA-Panel': '1' },
    body: JSON.stringify(body),
}).then(r => r.json());

function fail(message) {
    loginForm.classList.add('hidden');
    consent.classList.add('hidden');
    lead.textContent = 'No se puede continuar';
    errorBox.textContent = message;
}

let assistant = 'tu asistente';

async function load() {
    try {
        const data = await fetch(requestUrl).then(r => r.json());
        if (!data.success) return fail(data.error || 'La solicitud no es válida.');
        assistant = data.request.app;
        loginForm.classList.toggle('hidden', data.authenticated);
        consent.classList.toggle('hidden', !data.authenticated);
        if (!data.authenticated) {
            lead.textContent = `Entra con tu usuario para conectar ${assistant} con tu WhatsApp`;
            document.getElementById('username').focus();
            return;
        }
        lead.textContent = `${assistant} quiere conectarse a tu WhatsApp`;
        document.getElementById('connect-host').textContent = data.request.host;
        document.getElementById('connect-local').classList.toggle('hidden', !data.request.local);
    } catch (e) {
        fail('Error de conexión con el servidor.');
    }
}

loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorBox.textContent = '';
    loginButton.disabled = true;
    try {
        const data = await post('/api/login', {
            username: document.getElementById('username').value,
            password: document.getElementById('password').value,
        });
        if (data.success) await load();
        else errorBox.textContent = data.error || 'No se pudo iniciar sesión';
    } catch (err) {
        errorBox.textContent = 'Error de conexión con el servidor.';
    }
    loginButton.disabled = false;
});

async function answer(approve) {
    buttons.forEach(b => { b.disabled = true; });
    errorBox.textContent = '';
    try {
        const data = await post(requestUrl, { approve });
        if (!data.success) return fail(data.error || 'No se pudo completar.');
        consent.classList.add('hidden');
        lead.textContent = approve ? 'Listo. Volviendo...' : 'Cancelado. Volviendo...';
        window.location.replace(data.redirect);
    } catch (e) {
        errorBox.textContent = 'Error de conexión con el servidor.';
        buttons.forEach(b => { b.disabled = false; });
    }
}
buttons[0].addEventListener('click', () => answer(true));
buttons[1].addEventListener('click', () => answer(false));

load();
