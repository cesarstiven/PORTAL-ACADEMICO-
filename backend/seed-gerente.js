// Datos de demostración para el rol Gerente: 100 estudiantes, 12 docentes, 4 administrativos (Secretaria) y demo.gerente,
// con cartera de matrículas, abonos, notas de 3 cortes y vigencias de cuenta. Uso: node seed-gerente.js (después de schema.sql)
// Se puede correr varias veces (mismos datos). Para borrarlos: node limpiar-demo-gerente.js
// Todas las cuentas demo usan la clave de SEED_GERENTE_PASSWORD (backend/.env); no hay claves en el código.
const bcrypt = require('bcryptjs');
const db = require('./db');
const { periodoActual } = require('./academico');

const PASS = process.env.SEED_GERENTE_PASSWORD;

// Números pseudoaleatorios con semilla fija: cada corrida genera exactamente los mismos datos
let semilla = 20261108;
const azar = () => { semilla = (semilla + 0x6d2b79f5) | 0; let t = Math.imul(semilla ^ (semilla >>> 15), 1 | semilla); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const entre = (a, b) => a + Math.floor(azar() * (b - a + 1));
const uno = (lista) => lista[Math.floor(azar() * lista.length)];
const pesado = (pares) => { let r = azar() * pares.reduce((s, [, p]) => s + p, 0); for (const [v, p] of pares) { if ((r -= p) <= 0) return v; } return pares[0][0]; };
const nota = (base) => Math.max(0, Math.min(5, Math.round((base + (azar() - 0.5) * 1.2) * 10) / 10));

const NOMBRES = ['María', 'José', 'Luis', 'Ana', 'Carlos', 'Laura', 'Andrés', 'Daniela', 'Jorge', 'Valentina', 'Kevin', 'Yuleidis', 'Deivis', 'Yesenia', 'Brayan', 'Mayerlis', 'Jhon', 'Katherine', 'Alexander', 'Yarledis', 'Camilo', 'Paola', 'Eduardo', 'Marelvis', 'Sergio', 'Dayana', 'Hernán', 'Liliana', 'Wilmer', 'Eliana'];
const APELLIDOS = ['Pérez', 'Gutiérrez', 'Arias', 'Mendoza', 'Ospino', 'Fuentes', 'Barrios', 'Quintero', 'Maestre', 'Daza', 'Romero', 'Oñate', 'Zuleta', 'Martínez', 'Hernández', 'Castro', 'Rangel', 'Vega', 'Molina', 'Araújo', 'Pacheco', 'Díaz', 'Torres', 'Ramírez', 'Suárez'];
const nombreCompleto = () => `${uno(NOMBRES)} ${uno(APELLIDOS)} ${uno(APELLIDOS)}`;
const celular = () => `3${uno(['00', '01', '02', '04', '05', '10', '11', '12', '13', '14', '15', '16', '17', '20', '21', '23', '50'])}${String(entre(0, 9999999)).padStart(7, '0')}`;
const MUNICIPIOS = [['Agustín Codazzi', 34], ['Valledupar', 22], ['La Paz', 14], ['San Diego', 12], ['Becerril', 10], ['Manaure', 8]];
const JORNADAS = [['Mañana', 35], ['Tarde', 25], ['Sabatino', 22], ['Nocturno', 18]];
// Matrícula por módulos: 1 módulo = 1 mes de $100.000; se paga completo o de a $25.000 por semana
const PRECIO_MODULO = 100000;
const CUOTA = 25000;
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const BANCOS = ['Bancolombia', 'Davivienda', 'Banco de Bogotá', 'BBVA', 'Nequi', 'Banco Agrario'];
// Programas demo: los 5 técnicos (malla real de 3 semestres) y el Curso de Belleza (malla real de 10 meses)
const PROGRAMAS_DEMO = [['Auxiliar en Enfermería', 18], ['Auxiliar en Servicios Farmacéuticos', 15], ['Auxiliar Administrativo', 18],
    ['Seguridad Ocupacional y Laboral', 17], ['Asistente de Educación para la Primera Infancia', 17], ['Curso de Belleza', 15]];

async function main() {
    if (!PASS || PASS.length < 8) {
        console.error('❌ Define SEED_GERENTE_PASSWORD (mínimo 8 caracteres) en backend/.env antes de correr seed-gerente.js');
        process.exit(1);
    }
    const hash = await bcrypt.hash(PASS, 10);
    const periodo = periodoActual();
    const roles = Object.fromEntries((await db.query('SELECT id, nombre FROM roles')).rows.map((r) => [r.nombre, r.id]));
    const programas = Object.fromEntries((await db.query('SELECT id, nombre FROM programas')).rows.map((p) => [p.nombre, p.id]));
    const hoy = new Date(new Date().getTime() - 5 * 3600 * 1000); // fecha de Colombia
    const dia = (n) => { const d = new Date(Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth(), hoy.getUTCDate() + n)); return d.toISOString().slice(0, 10); };
    const finPeriodo = `${periodo.slice(0, 4)}-${periodo.endsWith('A') ? '06-30' : '12-15'}`;

    // ---- Cuentas ----
    const cuentas = [{ username: 'demo.gerente', nombre: 'Gerente Demo CEPDECO', rol: 'Gerente', vence: null, estado: 'ACTIVO', motivo: 'Periodo vigente' }];
    for (let i = 1; i <= 4; i++) {
        cuentas.push({ username: `demo.adm${String(i).padStart(2, '0')}`, nombre: nombreCompleto(), rol: 'Secretaria', cargo: true,
            vence: i === 4 ? dia(9) : dia(365), estado: 'ACTIVO', motivo: 'Periodo vigente' });
    }
    const docentes = [];
    for (let i = 1; i <= 12; i++) {
        const c = { username: `demo.doc${String(i).padStart(2, '0')}`, nombre: nombreCompleto(), rol: 'Docente', vence: finPeriodo, estado: 'ACTIVO', motivo: 'Periodo vigente' };
        if (i === 11) Object.assign(c, { vence: dia(5) });
        if (i === 12) Object.assign(c, { vence: dia(12) });
        if (i === 10) Object.assign(c, { vence: dia(-3), estado: 'INACTIVO_RETIRADO', motivo: 'Fin de contrato docente' });
        cuentas.push(c); docentes.push(c);
    }
    const estudiantes = [];
    for (let i = 1; i <= 100; i++) {
        const programa = pesado(PROGRAMAS_DEMO);
        // Belleza se dicta entre semana y los domingos
        const jornada = programa === 'Curso de Belleza' ? pesado([['Dominical', 50], ['Mañana', 25], ['Tarde', 25]]) : pesado(JORNADAS);
        // Estado de pago con correlaciones: Nocturno y Sabatino tienden a pagar más tarde
        const tarde = jornada === 'Nocturno' ? 1.7 : jornada === 'Sabatino' ? 1.2 : 1;
        const pago = pesado([['PAZ_Y_SALVO', 48], ['ABONO_PARCIAL', 20], ['POR_VENCER', 12 * tarde], ['PLAZO_VENCIDO', 15 * tarde]]);
        // Deserción: más probable con plazo vencido y en Nocturno
        const pDes = (pago === 'PLAZO_VENCIDO' ? 0.45 : 0.06) * (jornada === 'Nocturno' ? 1.6 : 1);
        const desertor = azar() < pDes;
        const e = { username: `demo.est${String(i).padStart(3, '0')}`, nombre: nombreCompleto(), rol: 'Estudiante', programa,
            municipio: pesado(MUNICIPIOS), jornada, pago, academico: desertor ? 'RETIRADO_DESERTOR' : 'ACTIVO',
            vence: desertor ? dia(-entre(5, 40)) : finPeriodo, estado: desertor ? 'INACTIVO_RETIRADO' : 'ACTIVO',
            motivo: desertor ? 'Retiro voluntario' : 'Periodo vigente' };
        cuentas.push(e); estudiantes.push(e);
    }

    // Documento ficticio único (empieza por 99) y celular con formato 3XX
    let n = 0;
    for (const c of cuentas) {
        n++;
        const r = await db.query(
            `INSERT INTO usuarios (username, password_hash, nombre_completo, email, tipo_documento, documento, telefono, rol_id, programa_id,
                                   municipio, jornada, estado_academico, estado_cuenta, fecha_vencimiento_acceso, motivo_estado, debe_cambiar_clave)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, FALSE)
             ON CONFLICT (username) DO UPDATE SET password_hash = EXCLUDED.password_hash, nombre_completo = EXCLUDED.nombre_completo,
                 telefono = EXCLUDED.telefono, rol_id = EXCLUDED.rol_id, programa_id = EXCLUDED.programa_id, municipio = EXCLUDED.municipio,
                 jornada = EXCLUDED.jornada, estado_academico = EXCLUDED.estado_academico, estado_cuenta = EXCLUDED.estado_cuenta,
                 fecha_vencimiento_acceso = EXCLUDED.fecha_vencimiento_acceso, motivo_estado = EXCLUDED.motivo_estado, debe_cambiar_clave = FALSE
             RETURNING id`,
            [c.username, hash, c.nombre, `${c.username}@demo.invalid`, c.rol === 'Estudiante' && n % 9 === 0 ? 'TI' : 'CC',
             `99${String(1000000 + n * 7919).slice(-8)}`, celular(), roles[c.rol], c.programa ? programas[c.programa] : null,
             c.municipio || null, c.jornada || null, c.academico || 'ACTIVO', c.estado, c.vence, c.motivo]
        );
        c.id = r.rows[0].id;
    }

    // ---- Malla real (la carga schema.sql). Se quitan las asignaturas de prueba "(demo)" de versiones anteriores. ----
    await db.query("DELETE FROM asignaturas WHERE nombre LIKE '% (demo)'");
    const malla = (await db.query(
        `SELECT p.nombre AS programa, p.unidad, pa.nivel, a.id, a.nombre, a.docente_id
         FROM programa_asignaturas pa JOIN programas p ON p.id = pa.programa_id JOIN asignaturas a ON a.id = pa.asignatura_id
         ORDER BY p.nombre, pa.nivel, a.nombre`)).rows;
    const mallaDe = (prog) => malla.filter((m) => m.programa === prog);
    // Docentes demo solo en asignaturas sin docente (no se pisa un docente que CEPDECO ya haya asignado)
    const sinDocente = [...new Set(malla.filter((m) => !m.docente_id).map((m) => m.id))];
    for (let k = 0; k < sinDocente.length; k++) {
        await db.query('UPDATE asignaturas SET docente_id = $2 WHERE id = $1 AND docente_id IS NULL', [sinDocente[k], docentes[k % 10].id]); // los docentes 11 y 12 quedan sin asignatura
    }

    // ---- Matrículas, notas, cartera y abonos (en bloque) ----
    const mats = [], notas = [], cartera = [], abonos = [], pagos = [];
    const anio = Number(periodo.slice(0, 4));
    const MESES_PERIODO = periodo.endsWith('A') ? [1, 2, 3, 4, 5, 6] : [7, 8, 9, 10, 11, 12];
    const mesHoy = hoy.getUTCFullYear() > anio ? 13 : hoy.getUTCMonth() + 1;
    const inicioPeriodo = new Date(Date.UTC(anio, MESES_PERIODO[0] - 1, 1));
    for (const e of estudiantes) {
        // Rendimiento: desertores y plazo vencido tienden a notas bajas
        const base = e.academico === 'RETIRADO_DESERTOR' ? 2.5 : e.pago === 'PLAZO_VENCIDO' ? 3.1 : 3.4 + azar() * 1.2;
        const sinCorte3 = e.academico === 'RETIRADO_DESERTOR' || azar() < 0.25;
        // Técnicos: las 5 asignaturas de su semestre actual. Belleza: los módulos ya iniciados (empezó en el primer mes del periodo).
        const belleza = e.programa === 'Curso de Belleza';
        const semestre = entre(1, 3);
        const cursando = mallaDe(e.programa).filter((m) => (belleza ? m.nivel <= Math.min(mesHoy, 12) - MESES_PERIODO[0] + 1 : m.nivel === semestre));
        for (const a of cursando) {
            mats.push({ estudiante_id: e.id, asignatura_id: a.id });
            const cortes = sinCorte3 ? [1, 2] : [1, 2, 3];
            cortes.forEach((corte) => notas.push({ estudiante_id: e.id, asignatura_id: a.id, corte, nota: nota(base) }));
        }
        // 6 módulos (uno por mes del periodo). El día de pago se elige para que hoy quede en el estado buscado.
        const hoyDia = hoy.getUTCDate();
        const diaPago = { POR_VENCER: Math.min(28, hoyDia + entre(0, 7)), ABONO_PARCIAL: Math.min(28, hoyDia + entre(8, 20)), PLAZO_VENCIDO: entre(1, 28), PAZ_Y_SALVO: entre(1, 28) }[e.pago];
        const modBelleza = (k) => mallaDe(e.programa).find((m) => m.nivel === k);
        const mod = MESES_PERIODO.map((m, k) => ({ concepto: belleza && modBelleza(k + 1) ? `Mes ${k + 1}: ${modBelleza(k + 1).nombre}` : `Módulo ${MESES[m - 1]} ${anio}`, valor: PRECIO_MODULO,
            desde: `${anio}-${String(m).padStart(2, '0')}-01`, limite: `${anio}-${String(m).padStart(2, '0')}-${String(diaPago).padStart(2, '0')}`, mes: m }));
        mod.forEach((x) => cartera.push({ estudiante_id: e.id, concepto: x.concepto, valor_total: x.valor, desde: x.desde, fecha_limite_pago: x.limite }));
        const exigible = mod.filter((x) => x.mes <= mesHoy).length * PRECIO_MODULO;
        const estilo = e.pago === 'PAZ_Y_SALVO' && azar() < 0.25 ? 'completo' : azar() < 0.55 ? 'semanal' : 'mensual';
        const debe = { PAZ_Y_SALVO: 0, POR_VENCER: CUOTA * entre(1, 4), ABONO_PARCIAL: CUOTA * entre(1, 4), PLAZO_VENCIDO: PRECIO_MODULO + CUOTA * entre(1, 4) }[e.pago];
        let pagado = estilo === 'completo' ? mod.length * PRECIO_MODULO : Math.max(0, exigible - debe);
        // Pagos: de a $25.000 (semanal), de a $100.000 (mensual) o todo de una vez, repartidos en el tiempo
        const trozo = estilo === 'semanal' ? CUOTA : estilo === 'mensual' ? PRECIO_MODULO : pagado;
        const nPagos = pagado > 0 ? Math.ceil(pagado / trozo) : 0;
        for (let k = 0; k < nPagos; k++) {
            const monto = Math.min(trozo, pagado - k * trozo);
            const enLinea = azar() < 0.6;
            const fecha = new Date(inicioPeriodo.getTime() + ((k + 1) / (nPagos + 1)) * (hoy.getTime() - inicioPeriodo.getTime()));
            pagos.push({ estudiante_id: e.id, ref: `DEMO-${e.username}-${k + 1}`, monto, medio: enLinea ? 'ePayco' : uno(['Efectivo', 'Transferencia', 'Nequi']),
                fecha: fecha.toISOString(), datos: enLinea ? { x_ref_payco: String(90000000 + entre(0, 9999999)), x_transaction_id: String(entre(1e8, 9e8)),
                    x_approval_code: String(entre(100000, 999999)), x_franchise: uno(['PSE', 'Nequi', 'Visa', 'Mastercard']), x_bank_name: uno(BANCOS),
                    x_transaction_date: fecha.toISOString().slice(0, 19).replace('T', ' '), x_amount: String(monto), x_currency_code: 'COP', x_test_request: 'TRUE' } : null });
            // Reparte el pago entre los módulos, del más antiguo al más nuevo (igual que el portal)
            let resto = monto;
            for (const x of mod) {
                x.pagado = x.pagado || 0;
                const parte = Math.min(resto, x.valor - x.pagado);
                if (parte <= 0) continue;
                x.pagado += parte; resto -= parte;
                abonos.push({ ref: `DEMO-${e.username}-${k + 1}`, estudiante_id: e.id, concepto: x.concepto, monto: parte, fecha: fecha.toISOString().slice(0, 10) });
                if (resto <= 0) break;
            }
        }
    }
    const json = (x) => JSON.stringify(x);
    await db.query(
        `INSERT INTO matriculas (estudiante_id, asignatura_id, periodo)
         SELECT estudiante_id, asignatura_id, $2 FROM json_to_recordset($1::json) AS x(estudiante_id int, asignatura_id int)
         ON CONFLICT (estudiante_id, asignatura_id) DO UPDATE SET periodo = EXCLUDED.periodo`, [json(mats), periodo]);
    const demoIds = estudiantes.map((e) => e.id);
    await db.query('DELETE FROM calificaciones WHERE matricula_id IN (SELECT id FROM matriculas WHERE estudiante_id = ANY($1))', [demoIds]);
    await db.query(
        `INSERT INTO calificaciones (matricula_id, corte, nota)
         SELECT m.id, x.corte, x.nota FROM json_to_recordset($1::json) AS x(estudiante_id int, asignatura_id int, corte int, nota numeric)
         JOIN matriculas m ON m.estudiante_id = x.estudiante_id AND m.asignatura_id = x.asignatura_id`, [json(notas)]);
    // Se rehacen los módulos y pagos de matrícula de los estudiantes demo
    await db.query("DELETE FROM transacciones WHERE usuario_id = ANY($1) AND tipo = 'MATRICULA'", [demoIds]);
    await db.query('DELETE FROM cartera_matriculas WHERE estudiante_id = ANY($1)', [demoIds]);
    await db.query(
        `INSERT INTO cartera_matriculas (estudiante_id, periodo, concepto, valor_total, desde, fecha_limite_pago)
         SELECT estudiante_id, $2, concepto, valor_total, desde, fecha_limite_pago
         FROM json_to_recordset($1::json) AS x(estudiante_id int, concepto text, valor_total numeric, desde date, fecha_limite_pago date)`, [json(cartera), periodo]);
    const secretaria = cuentas.find((c) => c.username === 'demo.adm01').id;
    await db.query(
        `INSERT INTO transacciones (referencia_pago, usuario_id, monto, moneda, estado, tipo, medio, registrado_por, datos_epayco, created_at, updated_at)
         SELECT ref, estudiante_id, monto, 'COP', 'ACCEPTED', 'MATRICULA', medio, CASE WHEN medio = 'ePayco' THEN NULL ELSE $2::int END, datos, fecha, fecha
         FROM json_to_recordset($1::json) AS x(ref text, estudiante_id int, monto numeric, medio text, datos jsonb, fecha timestamptz)`, [json(pagos), secretaria]);
    await db.query(
        `INSERT INTO abonos_matricula (cartera_id, monto, fecha, transaccion_id)
         SELECT cm.id, x.monto, x.fecha, t.id FROM json_to_recordset($1::json) AS x(ref text, estudiante_id int, concepto text, monto numeric, fecha date)
         JOIN cartera_matriculas cm ON cm.estudiante_id = x.estudiante_id AND cm.periodo = $2 AND cm.concepto = x.concepto
         JOIN transacciones t ON t.referencia_pago = x.ref`, [json(abonos), periodo]);

    const cuenta = (e) => estudiantes.filter((x) => x.pago === e).length;
    console.log(`✅ Demo gerencia (${periodo}): ${estudiantes.length} estudiantes, ${docentes.length} docentes, 4 administrativos y demo.gerente`);
    console.log(`   Pagos: ${cuenta('PAZ_Y_SALVO')} paz y salvo · ${cuenta('ABONO_PARCIAL')} abono parcial · ${cuenta('POR_VENCER')} por vencer · ${cuenta('PLAZO_VENCIDO')} plazo vencido`);
    console.log(`   Desertores: ${estudiantes.filter((e) => e.academico === 'RETIRADO_DESERTOR').length} · Matrículas: ${mats.length} · Notas: ${notas.length} · Pagos: ${pagos.length} · Abonos a módulos: ${abonos.length}`);
    process.exit(0);
}

main().catch((e) => { console.error('❌', e.message); process.exit(1); });
