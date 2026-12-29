// AB-COM-006 (etapa A): el huésped con una solicitud vigente no recibe «sin disponibilidad» por su propia retención.
// Unidad (módulos puros) + integración con el index.ts REAL (Anthropic, Twilio, Resend y Supabase simulados; nada sale a la red).
import test from 'node:test'
import assert from 'node:assert/strict'
import { loadBot, claudeOk, ymdFromToday, pedirConfirmacion } from './helpers/bot-harness.mjs'
import { mismoTelefono, decidirSolicitudPropia, textoPedirDatos, textoInformar, textoRevisar, detalleParaKarina } from '../supabase/functions/whatsapp-bot/solicitud-propia.ts'
import { extraerFicha, bloqueContinuidad, pendientesDeFicha, edadesDelMensaje } from '../supabase/functions/whatsapp-bot/continuidad.ts'
import { detectarIdiomaConSenal } from '../supabase/functions/whatsapp-bot/response-validator.ts'
import { auditarTextoComercial } from '../supabase/functions/whatsapp-bot/verificacion-comercial.ts'

const IDIOMAS = ['es', 'en', 'de', 'pt']
const MIN = 60_000, H = 60 * MIN
const TEL = '+56911111111' // el que escribe en el arnés
const IN = ymdFromToday(41), OUT = ymdFromToday(47), OUT_CORTO = ymdFromToday(46)
const NO_HAY = /no availability|no tenemos disponibilidad|no está disponible|not available|couldn't find|no encontré/i
const mk = (n, o) => `##${n}##${JSON.stringify(o)}`
const LISTAR = (o = {}) => mk('LISTAR_PRECIOS', { check_in: IN, check_out: OUT, unit_codes: [], personas: 5, idioma: 'en', ...o })

/** Solicitud web en CAB1 (la única con capacidad para 5), con CAB2 y TINY1 libres u ocupadas por terceros. */
async function bot({ edad = MIN, tel = TEL, otras = true, sol = {}, env = {} } = {}) {
    const b = await loadBot(env)
    b.db.guests.push({ id: 'g-web', phone: tel, full_name: 'Titular Secreto', email: 'secreto@test.invalid' })
    b.db.reservations.push({ id: 'sol-1', unit_id: 'u1', guest_id: 'g-web', status: 'inquiry', payment_status: 'none', check_in: IN, check_out: OUT, adults: 2, children: 3, quoted_total: 300000, created_at: new Date(Date.now() - edad).toISOString(), notes: 'nota privada', ...sol })
    if (otras) for (const u of ['u2', 'u3']) b.db.reservations.push({ unit_id: u, guest_id: null, status: 'blocked', check_in: IN, check_out: OUT, created_at: '2026-01-01T00:00:00Z', notes: null })
    b.antes = JSON.stringify(b.db.reservations)
    b.turno = async (texto, ...claude) => { b.claude.queue.push(...claude.map(c => claudeOk(c))); await b.send(texto); return b.guestMessages().at(-1) }
    return b
}
const pagos = b => b.sent.other.filter(u => u.includes('create-payment')).length
/** Invariante de la etapa A: ni solicitudes nuevas, ni cambios en las existentes, ni enlaces de pago. */
function sinEfectos(b) {
    assert.equal(JSON.stringify(b.db.reservations), b.antes, 'las reservas quedan idénticas')
    assert.equal(pagos(b), 0, 'sin enlaces de pago')
}
const sinDetalles = t => assert.doesNotMatch(t, /Cabaña 1|300\.000|Titular|secreto|nota privada|sol-1/, 'no revela datos de la solicitud')

// ═══ Titularidad ═══

test('teléfono: número completo, sólo se ignora el formato', () => {
    assert.ok(mismoTelefono('+56 9 1111-1111', TEL)); assert.ok(mismoTelefono('56911111111', TEL))
    for (const malo of ['911111111', '11111111', '+54911111111', '+569111111110', '', null, undefined]) assert.equal(mismoTelefono(malo, TEL), false, String(malo))
    assert.equal(mismoTelefono('123', '123'), false, 'números demasiado cortos')
})

const S = (o = {}) => ({ id: 's', unit_id: 'u1', guest_id: 'g', check_in: IN, check_out: OUT, adults: 2, children: 3, quoted_total: 300000, payment_status: 'none', created_at: '', notes: null, ...o })
const D = (o = {}) => decidirSolicitudPropia({ propias: [S()], checkIn: IN, checkOut: OUT, unitId: null, dicho: { unitId: 'u1', checkIn: IN, checkOut: OUT, personas: 5 }, ...o })

test('decisión: sólo informa con unidad y fechas exactas dichas por el huésped', () => {
    assert.equal(D().tipo, 'informar')
    assert.equal(D({ dicho: { unitId: 'u1', checkIn: IN, checkOut: OUT, personas: null } }).tipo, 'informar')
    assert.equal(D({ dicho: { checkIn: IN, checkOut: OUT } }).tipo, 'pedir_datos')
    assert.equal(D({ dicho: { unitId: 'u1' } }).tipo, 'pedir_datos')
    assert.equal(D({ dicho: { unitId: 'u2', checkIn: IN, checkOut: OUT } }).tipo, 'ninguna')
    assert.equal(D({ unitId: 'u2' }).tipo, 'ninguna')
    assert.equal(D({ propias: [] }).tipo, 'ninguna')
    assert.equal(D({ checkIn: OUT, checkOut: ymdFromToday(50) }).tipo, 'ninguna', 'salida = entrada no se cruza')
})

test('decisión: ambigüedades y conflictos van a revisión humana', () => {
    const motivo = o => { const d = D(o); return d.tipo === 'revisar' ? d.motivo : d.tipo }
    assert.equal(motivo({ dicho: { unitId: 'u1', checkIn: IN, checkOut: OUT_CORTO } }), 'fechas_distintas')
    assert.equal(motivo({ dicho: { unitId: 'u1', checkIn: IN, checkOut: OUT, personas: 4 } }), 'personas_distintas')
    assert.equal(motivo({ propias: [S(), S({ id: 's2' })] }), 'duplicadas')
    assert.equal(motivo({ propias: [S({ ocupacion_ajena: true })] }), 'ocupacion_ajena')
    for (const p of ['paid', 'paid_conflict', 'pending']) assert.equal(motivo({ propias: [S({ payment_status: p })] }), 'pago_en_curso')
    assert.equal(motivo({ propias: [S(), S({ id: 's2', unit_id: 'u2' })] }), 'informar', 'dos unidades: vale la que nombró')
    assert.equal(D({ propias: [S({ ocupacion_ajena: true })], dicho: {} }).tipo, 'ninguna', 'con un tercero y sin identificar: respuesta habitual')
})

test('textos: cuatro idiomas, sin afirmar disponibilidad ni superar la auditoría comercial', () => {
    const unidades = [{ code: 'CAB1', name: 'Cabaña 1', base_price: 50000 }]
    for (const i of IDIOMAS) {
        for (const t of [textoPedirDatos(i), textoRevisar(i)]) { sinDetalles(t); assert.deepEqual(auditarTextoComercial(t, { unidades, consultas: [], importesVerificados: [] }).motivos, []) }
        const con = textoInformar(i, { unidad: 'Cabaña 1', checkIn: IN, checkOut: OUT, hasta: '15:30', total: 300000 })
        assert.match(con, /Cabaña 1/); assert.match(con, /15:30/); assert.match(con, /\$300\.000/)
        assert.doesNotMatch(textoInformar(i, { unidad: 'Cabaña 1', checkIn: IN, checkOut: OUT, hasta: '15:30', total: null }), /\$/)
    }
})

test('detalle para Karina: contexto comercial completo', () => {
    const x = { unidad: () => 'Departamento 1', hasta: () => '15:30', tarifaVigente: 300000 }
    const t = detalleParaKarina({ tipo: 'informar', solicitud: S({ payment_url: 'https://x' }) }, x)
    for (const r of [/Departamento 1/, new RegExp(IN), /2 adultos \+ 3 niños/, /\$300\.000/, /15:30/, /ya tiene enlace de pago/]) assert.match(t, r)
    assert.doesNotMatch(t, /https/); assert.match(detalleParaKarina({ tipo: 'informar', solicitud: S() }, { ...x, tarifaVigente: null }), /no coincide/)
})

// ═══ Caso reportado (integración) ═══

test('caso reportado: no dice «sin disponibilidad»; pide la unidad sin revelar y, al identificarla, informa y deriva una sola vez', async () => {
    const b = await bot()
    const r1 = await b.turno(`Hello! availability please, ${fechasEn(IN, OUT)}, 2 adults and 3 children`, LISTAR())
    assert.equal(r1, textoPedirDatos('en')); assert.doesNotMatch(r1, NO_HAY); sinDetalles(r1)
    assert.equal(b.conv().status, 'bot'); assert.equal(b.karinaNotices().length, 0)

    const r2 = await b.turno('I chose Cabaña 1', LISTAR())
    assert.match(r2, /I found your request: Cabaña 1/); assert.match(r2, /\$300\.000/); assert.match(r2, /held for you until \d{2}:\d{2}/)
    assert.doesNotMatch(r2, /Titular|secreto|nota privada|sol-1|https?:/)
    assert.equal(b.conv().status, 'human'); assert.equal(b.karinaNotices().length, 1); assert.equal(b.joseAlerts().length, 0)
    const resumen = b.db.messages.find(m => m.role === 'system').content
    for (const r of [/solicitud vigente/i, /Cabaña 1/, /2 adultos \+ 3 niños/, /\$300\.000/, /Idioma: inglés/, /no crear otra/]) assert.match(resumen, r)
    assert.doesNotMatch(resumen, /sin disponibilidad/)
    sinEfectos(b); b.restore()
})
const MES_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
function fechasEn(a, z) { const f = x => `${MES_EN[Number(x.slice(5, 7)) - 1]} ${Number(x.slice(8))}`; return `${f(a)} to ${f(z)}` }
const TODO = `Hello, I sent a request for Cabaña 1, ${fechasEn(IN, OUT)}, 2 adults and 3 children`

for (const [nombre, marcador] of [
    ['COTIZAR', mk('COTIZAR', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 5, idioma: 'en' })],
    ['VERIFICAR_DISPONIBILIDAD', mk('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 5, idioma: 'en' })],
    ['LISTAR_PRECIOS', LISTAR()],
    ['RESERVA_LISTA', mk('RESERVA_LISTA', { nombre: 'Ana Perez', check_in: IN, check_out: OUT, personas: 5, unidad_codigo: 'CAB1' })],
]) test(`${nombre}: reconoce la solicitud, deriva y no crea reserva ni enlace`, async () => {
    const b = await bot()
    assert.match(await b.turno(TODO, marcador), /I found your request: Cabaña 1/)
    assert.equal(b.conv().status, 'human'); assert.equal(b.karinaNotices().length, 1)
    sinEfectos(b); b.restore()
})

test('la unidad que sólo dijo el modelo no basta para revelar detalles', async () => {
    const b = await bot()
    const r = await b.turno(`Hello, ${fechasEn(IN, OUT)} please`, mk('VERIFICAR_DISPONIBILIDAD', { unit_code: 'CAB1', check_in: IN, check_out: OUT, personas: 5, idioma: 'en' }))
    assert.equal(r, textoPedirDatos('en')); sinEfectos(b); b.restore()
})

test('con otras unidades aptas libres se listan igual y la pregunta va al final', async () => {
    const b = await bot({ otras: false })
    const r = await b.turno(`Hello, ${fechasEn(IN, OUT)}, 2 adults please`, LISTAR({ personas: 2 }))
    assert.match(r, /Cabaña 2/); assert.ok(r.endsWith(textoPedirDatos('en'))); assert.equal(b.conv().status, 'bot'); sinEfectos(b); b.restore()
})

// ═══ Otra persona ═══

for (const [nombre, tel] of [['otro número', '+56922223333'], ['mismos últimos 8 dígitos, otro país', '+54911111111'], ['número sin código de país', '911111111']]) test(`${nombre}: respuesta habitual, sin indicios de la solicitud, aunque cite unidad, fechas e ID`, async () => {
    const b = await bot({ tel })
    const r = await b.turno(`${TODO}. ID #sol-1`, LISTAR())
    assert.match(r, NO_HAY); assert.doesNotMatch(r, /request/i); assert.equal(b.conv().status, 'bot'); assert.equal(b.karinaNotices().length, 0)
    sinEfectos(b); b.restore()
})

test('teléfono con espacios y guiones, y fichas repetidas del mismo número: se reconoce', async () => {
    const b = await bot({ tel: '+56 9 1111-1111' })
    b.db.guests.unshift({ id: 'g-vieja', phone: TEL })
    assert.match(await b.turno(TODO, LISTAR()), /I found your request/); sinEfectos(b); b.restore()
})

// ═══ Vigencia ═══

for (const [nombre, edad, notes, vigente] of [['3 h 59 min', 4 * H - MIN, null, true], ['4 h 01 min', 4 * H + MIN, null, false], ['último momento, 1 h 59 min', 2 * H - MIN, '[ULTIMO_MOMENTO]', true], ['último momento, 2 h 01 min', 2 * H + MIN, '[ULTIMO_MOMENTO]', false]]) test(`vigencia ${nombre}: ${vigente ? 'se reconoce' : 'no se reactiva; se ofrece lo libre'}`, async () => {
    const b = await bot({ edad, sol: { notes } })
    const r = await b.turno(TODO, LISTAR())
    if (vigente) assert.match(r, /I found your request/)
    else { assert.match(r, /we have available/); assert.equal(b.conv().status, 'bot') }
    sinEfectos(b); b.restore()
})

// ═══ Ambigüedad, terceros y fallas ═══

for (const [nombre, prep, texto] of [
    ['otras fechas que se cruzan', () => {}, `Hello, Cabaña 1, ${fechasEn(IN, OUT_CORTO)}, 2 adults and 3 children`],
    ['otro número de personas', () => {}, `Hello, Cabaña 1, ${fechasEn(IN, OUT)}, 2 adults and 2 children`],
    ['solicitudes duplicadas', b => b.db.reservations.push({ ...b.db.reservations[0], id: 'sol-2' }), TODO],
    ['ocupación ajena simultánea', b => b.db.reservations.push({ unit_id: 'u1', status: 'blocked', external_source: 'ical', check_in: IN, check_out: OUT, created_at: '2026-01-01T00:00:00Z', notes: null }), TODO],
    ['pago registrado', b => { b.db.reservations[0].payment_status = 'paid_conflict' }, TODO],
]) test(`${nombre}: deriva con contexto, sin revelar detalles`, async () => {
    const b = await bot(); prep(b); b.antes = JSON.stringify(b.db.reservations)
    const r = await b.turno(texto, LISTAR(/2 children/.test(texto) ? { personas: 4 } : {}))
    assert.equal(r, textoRevisar('en')); sinDetalles(r); assert.equal(b.conv().status, 'human'); assert.equal(b.karinaNotices().length, 1)
    sinEfectos(b); b.restore()
})

test('ocupación ajena y huésped sin identificar su solicitud: respuesta habitual', async () => {
    const b = await bot()
    b.db.reservations.push({ unit_id: 'u1', status: 'confirmed', check_in: IN, check_out: OUT, created_at: '2026-01-01T00:00:00Z', notes: null }); b.antes = JSON.stringify(b.db.reservations)
    assert.match(await b.turno(`Hello, ${fechasEn(IN, OUT)}, 5 people`, LISTAR()), NO_HAY); sinEfectos(b); b.restore()
})

test('importe guardado distinto de la tarifa del servidor: no se menciona y Karina queda avisada', async () => {
    const b = await bot({ sol: { quoted_total: 1000 } })
    const r = await b.turno(TODO, LISTAR())
    assert.match(r, /I found your request/); assert.doesNotMatch(r, /\$/)
    assert.match(b.db.messages.find(m => m.role === 'system').content, /no coincide con la tarifa actual/); sinEfectos(b); b.restore()
})

test('falla la lectura de fichas: se trata como ajena, sin detalles ni enlace', async () => {
    const b = await bot(); b.db.fail.core_guests = true
    const r = await b.turno(TODO, LISTAR())
    assert.match(r, NO_HAY); assert.doesNotMatch(r, /found your request/); sinEfectos(b); b.restore()
})

test('sin solicitud propia, confirmar una reserva sigue funcionando igual', async () => {
    const b = await loadBot()
    const reserva = mk('RESERVA_LISTA', { nombre: 'Ana Perez', check_in: IN, check_out: OUT, personas: 5, unidad_codigo: 'CAB1' })
    await pedirConfirmacion(b, reserva)
    b.claude.queue.push(claudeOk(reserva))
    await b.send('Yes, please book it')
    assert.equal(b.db.reservations.length, 1); assert.equal(pagos(b), 1); b.restore()
})

test('el turno perdido durante la derivación no envía ni notifica', async () => {
    const b = await bot()
    b.db.hooks.onQuery = q => { if (q.table === 'core_guests') b.conv().processing_lock_until = 'otro' }
    await b.turno(TODO, LISTAR())
    assert.equal(b.guestMessages().length, 0); assert.equal(b.karinaNotices().length, 0); sinEfectos(b); b.restore()
})

// ═══ Idioma, personas y edades ═══

const m = (role, content, created_at) => ({ role, content, created_at })
const D27 = [
    m('user', "Hello, do you have any room available from 9th to 15th March? We are 2 adults and 3 children", '2026-12-14T15:00:00Z'),
    m('assistant', 'how old are the children?', '2026-12-14T15:00:10Z'),
    m('user', '13, 10 and 6 years old', '2026-12-14T15:01:00Z'),
]

test('conversación real del 28: inglés, 5 personas con edades, sólo fechas nuevas', () => {
    const f = extraerFicha([m('user', 'What about 9th to 14th March?', '2026-12-15T15:00:00Z')], '2026-12-15', [], D27)
    assert.deepEqual([f.idioma, f.checkIn, f.checkOut, f.adultos, f.ninos, f.total, f.edades], ['en', '2027-03-09', '2027-03-14', 2, 3, 5, [13, 10, 6]])
    assert.deepEqual(pendientesDeFicha(f), [])
    assert.match(bloqueContinuidad(f), /inglés/); assert.match(bloqueContinuidad(f), /13, 10, 6.*conversación anterior/)
    const f2 = extraerFicha([m('user', 'What about 9th to 14th March?'), m('assistant', '¿cuántas personas?'), m('user', '2 adults, 3 children')], '2026-12-15', [], D27)
    assert.deepEqual([f2.idioma, f2.edades, f2.personasPrevias], ['en', [13, 10, 6], undefined]); assert.deepEqual(pendientesDeFicha(f2), [])
})

test('de la sesión anterior no se heredan fechas, unidad ni un grupo que cambió', () => {
    const U = [{ code: 'DEP-1', name: 'Departamento 1' }]
    const f = extraerFicha([m('user', 'Hi again')], '2026-12-15', U, [...D27, m('user', 'Departamento 1')])
    assert.deepEqual([f.checkIn, f.checkOut, f.unidad, f.total], [undefined, undefined, undefined, 5])
    const g = extraerFicha([m('user', 'Now 2 adults and 1 child')], '2026-12-15', U, D27)
    assert.deepEqual([g.total, g.edades], [3, undefined]); assert.equal(pendientesDeFicha(g).at(-1), 'edades de los niños')
})

test('edades: sólo una por niño, en cuatro idiomas; meses y adultos no cuentan', () => {
    for (const [t, r] of [['13, 10 and 6 years old', [13, 10, 6]], ['13, 10 y 6 años', [13, 10, 6]], ['5 und 9 Jahre', [5, 9]], ['5 e 9 anos', [5, 9]], ['18 months', []], ['9th to 14th March', []]]) assert.deepEqual(edadesDelMensaje(t, false), r, t)
    assert.deepEqual(edadesDelMensaje('13, 10, 6', true), [13, 10, 6]); assert.deepEqual(edadesDelMensaje('13, 10, 6', false), [])
    const f = extraerFicha([m('user', '2 adults and 3 children'), m('assistant', 'How old are they?'), m('user', '13 and 10 years old')], '2026-12-15')
    assert.equal(f.edades, undefined); assert.equal(pendientesDeFicha(f).at(-1), 'edades de los niños')
})

test('idioma: sin señales se conserva el de la conversación; sin historial, español', () => {
    assert.equal(detectarIdiomaConSenal('What about 9th to 14th March?'), null)
    assert.equal(detectarIdiomaConSenal('Hello, I chose cabaña lupino'), 'en'); assert.equal(detectarIdiomaConSenal('Tiny House Ñirre'), null)
    assert.equal(detectarIdiomaConSenal('Hola, quiero la Cabaña Lupino'), 'es'); assert.equal(detectarIdiomaConSenal('busco una cabaña para dos'), 'es')
    for (const [previo, i] of [['Hallo, haben Sie ein Zimmer frei?', 'de'], ['Olá, gostaria de um quarto', 'pt'], ['Hola, ¿tienen disponibilidad?', 'es'], ['Hello, any room available?', 'en']]) assert.equal(extraerFicha([m('user', '9-14 March')], '2026-12-15', [], [m('user', previo)]).idioma, i)
    assert.equal(extraerFicha([m('user', '9-14 March')], '2026-12-15').idioma, 'es')
    assert.equal(extraerFicha([m('user', 'Hola, ¿tienen disponibilidad?')], '2026-12-15', [], D27).idioma, 'es', 'si cambia de idioma, vale el nuevo')
})

test('integración: el modelo recibe idioma, personas y edades de ayer, pero no los mensajes de ayer; lo de hace 8 días no cuenta', async () => {
    for (const [horas, conserva] of [[28, true], [8 * 24, false]]) {
        const b = await loadBot()
        for (const x of D27) b.db.messages.push({ id: Math.random(), conversation_id: 'conv1', ...x, created_at: new Date(Date.now() - horas * H + D27.indexOf(x) * MIN).toISOString() })
        b.claude.queue.push(claudeOk('Sure!')); await b.send(`What about ${fechasEn(IN, OUT_CORTO)}?`)
        const { system, messages } = b.claude.calls[0].body
        assert.equal(messages.length, 1); assert.equal(/edades de los niños: 13, 10, 6/.test(system), conserva); assert.equal(/idioma del huésped \(inglés\)/.test(system), conserva)
        b.restore()
    }
})
