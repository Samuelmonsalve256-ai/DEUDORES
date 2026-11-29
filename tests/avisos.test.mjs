// Pruebas de la funcion de avisos (supabase/functions/deudores-avisos/index.ts):
// cifrado Web Push, firma VAPID y calculo de lo que hay que cobrar.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const ece = require('http_ece');
const webpush = require('web-push');

const aqui = path.dirname(fileURLToPath(import.meta.url));
const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-')), 'fn.mjs');
fs.copyFileSync(path.join(aqui, '../supabase/functions/deudores-avisos/index.ts'), tmp);
const fn = await import(pathToFileURL(tmp).href);

let fallos = 0;
const ok = (c, m) => { console.log((c ? 'OK   ' : 'FALLA') + ' ' + m); if (!c) fallos++; };

// Cifrado: un receptor independiente (http_ece) descifra el mensaje
const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
const authSecret = crypto.randomBytes(16);
const texto = JSON.stringify({title: '🔴 Cobros para hoy · $1.250.000', body: 'Hoy: Juan $500.000\nAtrasados: Ñandú'});
const cuerpo = await fn.cifrarMensaje(fn.b64url(ua.getPublicKey()), fn.b64url(authSecret), texto);
ok(ece.decrypt(Buffer.from(cuerpo), {version: 'aes128gcm', privateKey: ua, authSecret}).toString('utf8') === texto, 'avisos: el mensaje cifrado se descifra igual (RFC 8291)');

// VAPID
const vapid = await fn.generarClavesVapid();
const auth = await fn.firmaVapid('https://web.push.apple.com/abc', vapid, 'https://samuelmonsalve256-ai.github.io/DEUDORES/');
const m = auth.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
ok(!!m, 'avisos: cabecera vapid t=..., k=...');
const pub = await crypto.webcrypto.subtle.importKey('raw', fn.deB64url(m[4]), {name: 'ECDSA', namedCurve: 'P-256'}, false, ['verify']);
ok(await crypto.webcrypto.subtle.verify({name: 'ECDSA', hash: 'SHA-256'}, pub, fn.deB64url(m[3]), new TextEncoder().encode(m[1] + '.' + m[2])), 'avisos: firma ES256 valida');
const claims = JSON.parse(Buffer.from(fn.deB64url(m[2])).toString());
ok(claims.aud === 'https://web.push.apple.com' && claims.exp > Date.now() / 1000 && /^https:/.test(claims.sub), 'avisos: JWT con aud, exp y sub');
try { webpush.setVapidDetails('https://samuelmonsalve256-ai.github.io/DEUDORES/', vapid.publica, vapid.privada.d); ok(true, 'avisos: web-push acepta las claves'); }
catch (e) { ok(false, 'avisos: web-push acepta las claves: ' + e.message); }

// Calculo
const hoy = '2026-10-09';
const av = fn.calcularAvisos([
  {nombre: 'JUAN PEREZ GOMEZ', monto: 1000000, cuotas: [{monto: 500000, fecha: '2026-10-01'}, {monto: 500000, fecha: '2026-10-09'}], abonos: [{monto: 200000}]},
  {nombre: 'ANA', monto: 300000, cuotas: [{monto: 300000, fecha: '2026-10-10'}], abonos: []},
  {nombre: 'PAGADO', monto: 100, cuotas: [{monto: 100, fecha: '2026-10-01'}], abonos: [], pagado: true},
  {nombre: 'ARCHIVADO', monto: 100, cuotas: [{monto: 100, fecha: '2026-10-01'}], abonos: [], archivado: true},
  {nombre: 'SIN CUOTAS', monto: 50000, fechaPago: '2026-10-09', abonos: []},
], hoy);
ok(av.atrasados.length === 1 && Math.round(av.atrasados[0].monto) === 300000 && av.atrasados[0].dias === 8, 'avisos: atrasado de Juan (300.000, 8 dias)');
ok(av.deHoy.length === 2 && av.deManana.length === 1, 'avisos: 2 para hoy y 1 para mañana; ignora pagados y archivados');
const msgs = fn.armarMensajes(av, {backup: {frecuencia: 'mensual', ultimo: '2026-09-09'}}, hoy);
ok(msgs.map(x => x.title.slice(0, 2)).join('') === '🔴🟡💾', 'avisos: rojo (cobros), amarillo (mañana), backup');
ok(msgs[0].title.includes('$850.000'), 'avisos: total para cobrar hoy $850.000');
ok(fn.armarMensajes({atrasados: [], deHoy: [], deManana: []}, {backup: {frecuencia: 'mensual', ultimo: '2026-10-01'}}, hoy).length === 0, 'avisos: nada que avisar => no se envia nada');
const sinBackup = fn.armarMensajes({atrasados: [], deHoy: [], deManana: []}, {backup: {frecuencia: 'semanal', ultimo: '2026-10-02'}}, hoy);
ok(sinBackup.length === 1 && sinBackup[0].title.startsWith('💾'), 'avisos: backup semanal cumplido (7 dias) => recordatorio');
const repetido = fn.armarMensajes({atrasados: [], deHoy: [], deManana: []}, {backup: {frecuencia: 'semanal', ultimo: '2026-09-30'}}, hoy);
ok(repetido.length === 0, 'avisos: el recordatorio de backup se repite cada 3 dias, no todos los dias');

// Dos avisos al dia
ok(fn.horasDeAviso({}).join() === '8' && fn.horasDeAviso({avisos: {hora: 12}}).join() === '12', 'avisos: sin ajuste => 8 a.m.; ajuste viejo de una hora se respeta');
ok(fn.horasDeAviso({avisos: {hora: 9, horas: [17, 9]}}).join() === '9,17', 'avisos: dos horas, ordenadas');
const dos = {avisos: {hora: 8, horas: [8, 17], activos: true}};
ok(fn.avisoDeLaHora(dos, 8).primera === true && fn.avisoDeLaHora(dos, 17).primera === false && fn.avisoDeLaHora(dos, 12) === null, 'avisos: a las 8 el primero, a las 5 p.m. el segundo, a otra hora nada');
ok(fn.avisoDeLaHora(dos, 8).tipo !== fn.avisoDeLaHora(dos, 17).tipo, 'avisos: cada aviso del dia se marca aparte (no se bloquean entre si)');
ok(fn.avisoDeLaHora({avisos: {horas: [8, 17], activos: false}}, 8) === null, 'avisos: desactivados => no se envia');
const tarde = fn.armarMensajes(av, {backup: {frecuencia: 'mensual', ultimo: '2026-09-09'}}, hoy, {primera: false});
ok(tarde.length === 2 && tarde[0].title.startsWith('🔴 Siguen pendientes hoy') && !tarde.some(x => x.title.startsWith('💾')), 'avisos: el de la tarde dice "Siguen pendientes" y no repite el backup');

// Promesas de pago y avisos discretos
const clientesP = [{id: 'c1', nombre: 'JUAN PEREZ GOMEZ', promesas: [
  {id: 'p1', fecha: hoy, monto: 200000, desde: '2026-10-05', prestamoId: ''},
  {id: 'p2', fecha: hoy, monto: 50000, desde: '2026-10-05', estado: 'cumplida'},
  {id: 'p3', fecha: '2026-10-12', monto: 10000, desde: '2026-10-05'}]},
  {id: 'c2', nombre: 'ANA', promesas: [{id: 'p4', fecha: hoy, monto: 100000, desde: '2026-10-05', prestamoId: 'd2'}]}];
const prestP = [{id: 'd1', clienteId: 'c1', abonos: [{monto: 50000, fecha: '2026-10-06'}]}, {id: 'd2', clienteId: 'c2', abonos: [{monto: 100000, fecha: '2026-10-08'}]}];
const ph = fn.promesasDeHoy(clientesP, prestP, hoy);
ok(ph.length === 1 && ph[0].nombre === 'JUAN PEREZ' && ph[0].monto === 150000, 'promesas: solo la de hoy sin cumplir (Juan, faltan $150.000); Ana ya pago y la marcada cumplida no cuenta');
// Varias promesas del mismo prestamo: cada pago cuenta una sola vez (no se cumplen todas con un solo pago)
const semanal = [{id: 'c3', nombre: 'SEBASTIAN CARDENAS', promesas: ['2026-12-02', '2026-12-09', '2026-12-16'].map((f, i) => ({id: 's' + i, fecha: f, monto: 300000, desde: '2026-11-25', prestamoId: 'd3'}))}];
const pSem = [{id: 'd3', clienteId: 'c3', abonos: [{monto: 500000, fecha: '2026-11-26'}]}];
const asig = fn.asignarPromesas(semanal[0], pSem);
ok(asig.s0.completaEl === '2026-11-26' && asig.s1.completaEl === null && asig.s1.pagado === 200000 && asig.s2.pagado === 0, 'promesas semanales: un pago de $500.000 cumple solo la primera; la segunda lleva $200.000 y la tercera nada');
const ph2 = fn.promesasDeHoy(semanal, pSem, '2026-12-09');
ok(ph2.length === 1 && ph2[0].monto === 100000, 'promesas semanales: el 9 de diciembre sí llega el aviso por los $100.000 que faltan');
const conProm = fn.armarMensajes({atrasados: [], deHoy: [], deManana: [], promesas: ph}, {backup: {frecuencia: 'mensual', ultimo: '2026-10-01'}}, hoy);
ok(conProm.length === 1 && conProm[0].title.startsWith('🤝') && /JUAN PEREZ \$150\.000/.test(conProm[0].body) && /tab=promesas/.test(conProm[0].url), 'promesas: llega el aviso 🤝 con nombre y valor, y abre Compromisos');
const disc = fn.armarMensajes(Object.assign({}, av, {promesas: ph}), {avisos: {discretos: true}, backup: {frecuencia: 'mensual', ultimo: '2026-10-01'}}, hoy);
ok(disc.length === 3 && disc.every(m => !/JUAN|ANA|\$/.test(m.title + m.body)), 'avisos discretos: sin nombres ni valores (' + disc.map(m => m.body).join(' | ') + ')');

// C.7 Reintento: si el aviso no se pudo enviar, se intenta en las 2 horas siguientes (sin pisar el siguiente aviso)
const dosH = {avisos: {horas: [8, 17]}};
ok(fn.avisosDeLaHora(dosH, 8).map(a => a.tipo).join() === 'diario-8' && fn.avisosDeLaHora(dosH, 10).map(a => a.tipo).join() === 'diario-8' &&
   fn.avisosDeLaHora(dosH, 11).length === 0 && fn.avisosDeLaHora(dosH, 17)[0].primera === false, 'reintento: el aviso de las 8 se puede reintentar hasta las 10; a las 11 ya no');
ok(fn.avisosDeLaHora({avisos: {horas: [9, 10]}}, 10).map(a => a.tipo).join() === 'diario-10', 'reintento: no se mezcla con el siguiente aviso del dia');
ok(fn.igualSeguro('abc123', 'abc123') && !fn.igualSeguro('abc123', 'abc124') && !fn.igualSeguro('', '') && !fn.igualSeguro(null, 'x'), 'la clave del cron se compara de forma segura');
// Backup automatico cada 15 dias, guarda los 6 ultimos
ok(fn.tocaBackup([], hoy) && fn.tocaBackup(['backup-2026-09-24.json'], hoy) && !fn.tocaBackup(['backup-2026-09-25.json', 'otro.txt'], hoy), 'backup automatico: toca cada 15 dias (y si no hay ninguno)');
const muchos = ['01', '02', '03', '04', '05', '06', '07', '08'].map(m => 'backup-2026-' + m + '-01.json');
ok(fn.backupsParaBorrar(muchos).join() === 'backup-2026-02-01.json,backup-2026-01-01.json', 'backup automatico: se borran los mas viejos y quedan los 6 ultimos');
const bkAuto = fn.armarBackup([{id: 'd1'}], [{id: 'c1'}], {negocio: {nombre: 'X'}, pin: {hash: 'h'}}, '2026-10-09T13:00:00Z');
ok(bkAuto.version === 'deudores_v4' && bkAuto.datos.length === 1 && bkAuto.clientes.length === 1 && !bkAuto.ajustes.pin && bkAuto.automatico, 'backup automatico: mismo formato que el de la app y sin el PIN');
ok(fn.fechaColombia('2026-10-09T01:30:00Z') === '2026-10-08' && fn.fechaColombia('2026-10-09') === '2026-10-09', 'B.5 un backup a las 8:30 p.m. de Colombia cuenta como de ese dia');
ok(fn.armarMensajes({atrasados: [], deHoy: [], deManana: []}, {backup: {frecuencia: 'nunca'}}, hoy).length === 0, 'el recordatorio de descargar el backup se puede apagar');
// B.1 Interes por meses de calendario (prestamos nuevos) y el calculo anterior para los antiguos
ok(fn.calcInterest(1000000, 10, '2026-02-01', '2026-03-01', 'meses') === 1100000 && fn.calcInterest(1000000, 10, '2026-01-01', '2027-01-01', 'meses') === 2200000 &&
   fn.calcInterest(1000000, 10, '2026-02-01', '2026-03-01') === 1091992, 'B.1 la funcion de avisos calcula el interes igual que la app');

console.log(fallos ? '\n' + fallos + ' FALLAS (avisos)' : '\nAVISOS: TODO OK');
process.exit(fallos ? 1 : 0);
