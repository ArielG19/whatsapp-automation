<?php
// Vigilante de WA Automator: lo ejecuta una tarea programada del alojamiento cada 2-3 minutos, aparte de la app.
// Sus visitas además la mantienen encendida: el alojamiento apaga la app tras 5 minutos sin peticiones.
// Pregunta a la app si WhatsApp está conectado y, si lleva un rato sin estarlo (o la app no responde), envía un correo.
// La app copia este archivo a su carpeta de datos y deja al lado vigilancia.json con la configuración.

const MINUTOS_PARA_AVISAR = 10;
const REPETIR_CADA_HORAS = 24;

// Decide qué hacer a partir del estado actual y de lo que se recuerda de la vez anterior.
// Devuelve [memoria nueva, correo a enviar: null | 'activada' | 'caida' | 'recuperada']
function decidir(array $memoria, bool $ok, int $ahora): array {
    if ($ok) {
        $correo = !empty($memoria['avisado']) ? 'recuperada' : (empty($memoria['iniciada']) ? 'activada' : null);
        return [['iniciada' => true, 'caidaDesde' => null, 'avisado' => null], $correo];
    }
    $desde = $memoria['caidaDesde'] ?? $ahora;
    $avisado = $memoria['avisado'] ?? null;
    $toca = ($ahora - $desde >= MINUTOS_PARA_AVISAR * 60 - 30)
        && (!$avisado || $ahora - $avisado >= REPETIR_CADA_HORAS * 3600);
    return [
        ['iniciada' => !empty($memoria['iniciada']), 'caidaDesde' => $desde, 'avisado' => $toca ? $ahora : $avisado],
        $toca ? 'caida' : null,
    ];
}

function motivo(string $estado): string {
    switch ($estado) {
        case 'waiting': return 'WhatsApp se ha desvinculado: hay que volver a escanear el código QR desde el panel.';
        case 'app': return 'La app no responde en el servidor.';
        case 'bloqueado': return 'WhatsApp Web se ha quedado bloqueado y no contesta.';
        default: return 'WhatsApp no consigue conectarse.';
    }
}

function texto(string $correo, string $estado, array $memoria, string $panel): array {
    if ($correo === 'activada') {
        return ['WA Automator: aviso de desconexión activado',
            "Todo funciona: WhatsApp está conectado.\n\nA partir de ahora recibirás un correo si pasan " . MINUTOS_PARA_AVISAR
            . " minutos sin conexión.\n\nPuedes cambiar la dirección o desactivarlo en el panel, en Recordatorios:\n$panel\n"];
    }
    if ($correo === 'recuperada') {
        return ['WA Automator: WhatsApp vuelve a estar conectado', "WhatsApp vuelve a estar conectado y la app funciona con normalidad.\n\n$panel\n"];
    }
    return ['WA Automator: WhatsApp está desconectado',
        motivo($estado) . "\n\nSin conexión desde las " . date('H:i \d\e\l d/m', $memoria['caidaDesde'])
        . ".\n\nMientras tanto no funcionan los recordatorios, el modo ocupado ni Claude.\n\nAbre el panel para ver qué ocurre:\n$panel\n"];
}

function enviarCorreo(string $para, string $de, string $asunto, string $cuerpo): bool {
    $cabeceras = "From: WA Automator <$de>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64";
    return mail($para, '=?UTF-8?B?' . base64_encode($asunto) . '?=', chunk_split(base64_encode($cuerpo)), $cabeceras, "-f$de");
}

// ['ok' => bool, 'estado' => string]
function consultar(string $url): array {
    $c = curl_init($url);
    curl_setopt_array($c, [CURLOPT_RETURNTRANSFER => true, CURLOPT_TIMEOUT => 40, CURLOPT_USERAGENT => 'wa-automator-vigilante']);
    $r = json_decode((string) curl_exec($c), true);
    if (!is_array($r) || !isset($r['estado'])) return ['ok' => false, 'estado' => 'app'];
    return ['ok' => !empty($r['ok']), 'estado' => (string) $r['estado']];
}

function vigilar(): void {
    $config = json_decode((string) @file_get_contents(__DIR__ . '/vigilancia.json'), true);
    if (!is_array($config) || empty($config['url'])) { echo "Sin configurar\n"; return; }
    date_default_timezone_set($config['zona'] ?? 'Europe/Madrid');

    $archivo = __DIR__ . '/vigilancia-estado.json';
    if (empty($config['activo'])) {
        // Sin correos, pero la visita se hace igual: sin ella el alojamiento apagaría la app
        $actual = consultar($config['url']);
        @unlink($archivo);
        echo date('H:i') . ' ' . ($actual['ok'] ? 'conectado' : 'sin conexion: ' . $actual['estado']) . " (correos desactivados)\n";
        return;
    }
    $memoria = json_decode((string) @file_get_contents($archivo), true) ?: [];
    $actual = consultar($config['url']);
    [$nueva, $correo] = decidir($memoria, $actual['ok'], time());

    if ($correo) {
        [$asunto, $cuerpo] = texto($correo, $actual['estado'], $nueva, $config['panel']);
        if (!enviarCorreo($config['para'], $config['de'], $asunto, $cuerpo)) {
            echo "No se pudo enviar el correo ($correo)\n";
            // Sin apuntarlo como enviado, se reintenta en la próxima pasada
            if ($correo === 'caida') $nueva['avisado'] = $memoria['avisado'] ?? null;
            else $nueva = $memoria;
        } else {
            echo "Correo enviado ($correo)\n";
        }
    }
    file_put_contents($archivo, json_encode($nueva), LOCK_EX);
    echo date('H:i') . ' ' . ($actual['ok'] ? 'conectado' : 'sin conexion: ' . $actual['estado']) . "\n";
}

if (!defined('VIGILAR_PRUEBA')) vigilar();
