const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const ExcelJS = require('exceljs');

process.env.JWT_SECRET = 'test-secret-admin-cepdeco-2026';

function crearEstadoInicial() {
    return {
        roles: [
            { id: 1, nombre: 'Estudiante' },
            { id: 2, nombre: 'Docente' },
            { id: 3, nombre: 'Administrador' }
        ],
        programas: [
            { id: 1, nombre: 'Auxiliar Administrativo', unidad: 'semestre' },
            { id: 2, nombre: 'Curso de Belleza', unidad: 'mes' }
        ],
        usuarios: [
            { id: 1, username: 'admin1', password_hash: '$2a$10$hashadmin1', nombre_completo: 'Admin Uno', email: 'admin1@t.co', rol_id: 3, programa_id: null, estado_academico: 'ACTIVO', estado_cuenta: 'ACTIVO', fecha_vencimiento_acceso: null },
            { id: 2, username: 'admin2', password_hash: '$2a$10$hashadmin2', nombre_completo: 'Admin Dos', email: 'admin2@t.co', rol_id: 3, programa_id: null, estado_academico: 'ACTIVO', estado_cuenta: 'ACTIVO', fecha_vencimiento_acceso: null },
            { id: 3, username: 'docente1', password_hash: '$2a$10$hashdoc1', nombre_completo: 'Docente Uno', email: 'doc1@t.co', rol_id: 2, programa_id: null, estado_academico: 'ACTIVO', estado_cuenta: 'ACTIVO', fecha_vencimiento_acceso: null },
            { id: 4, username: 'docente_inactivo', password_hash: '$2a$10$hashdoc2', nombre_completo: 'Docente Inactivo', email: 'doc2@t.co', rol_id: 2, programa_id: null, estado_academico: 'ACTIVO', estado_cuenta: 'INACTIVO_RETIRADO', fecha_vencimiento_acceso: null },
            { id: 10, username: 'est_activo', password_hash: '$2a$10$hashest1', nombre_completo: 'Estudiante Activo', email: 'est1@t.co', rol_id: 1, programa_id: 1, estado_academico: 'ACTIVO', estado_cuenta: 'ACTIVO', fecha_vencimiento_acceso: null },
            { id: 11, username: 'est_inactivo', password_hash: '$2a$10$hashest2', nombre_completo: 'Estudiante Inactivo', email: 'est2@t.co', rol_id: 1, programa_id: 1, estado_academico: 'RETIRADO_DESERTOR', estado_cuenta: 'INACTIVO_RETIRADO', fecha_vencimiento_acceso: null },
            { id: 12, username: 'est_belleza', password_hash: '$2a$10$hashest3', nombre_completo: 'Estudiante Belleza', email: 'est3@t.co', rol_id: 1, programa_id: 2, estado_academico: 'ACTIVO', estado_cuenta: 'ACTIVO', fecha_vencimiento_acceso: null }
        ],
        asignaturas: [
            { id: 101, nombre: 'Informática 1 y 2', docente_id: 3 },
            { id: 102, nombre: 'Nombre Muy Largo De Asignatura De Belleza Para Probar Truncado De Concepto De Cobro Mensual', docente_id: 3 },
            { id: 103, nombre: 'Bioseguridad y limpieza facial', docente_id: 3 },
            { id: 104, nombre: 'Visagismo – cejas', docente_id: 3 },
            { id: 105, nombre: 'Pestañas', docente_id: 3 }
        ],
        programa_asignaturas: [
            { programa_id: 2, asignatura_id: 102, nivel: 1 },
            { programa_id: 2, asignatura_id: 103, nivel: 2 },
            { programa_id: 2, asignatura_id: 104, nivel: 3 },
            { programa_id: 2, asignatura_id: 105, nivel: 4 }
        ],
        periodos: [
            { codigo: '2026-A', estado: 'cerrado' },
            { codigo: '2026-B', estado: 'abierto' }
        ],
        matriculas: [
            { id: 1, estudiante_id: 10, asignatura_id: 101, periodo: '2026-A', estado: 'activa' }
        ],
        auditoria_matriculas: [],
        cartera_matriculas: [
            { id: 50, estudiante_id: 10, periodo: '2026-B', concepto: 'Módulo julio 2026', valor_total: 100000, desde: '2026-07-01', fecha_limite_pago: '2026-07-15' },
            { id: 51, estudiante_id: 11, periodo: '2026-B', concepto: 'Módulo julio 2026', valor_total: 100000, desde: '2026-07-01', fecha_limite_pago: '2026-07-15' }
        ],
        transacciones: [],
        abonos_matricula: [],
        certificados: [
            { id: 1, usuario_id: 10, codigo_verificacion: 'CEP-2026-TEST', activo: true }
        ],
        seqAsignatura: 200,
        seqMatricula: 10,
        seqCartera: 60,
        seqTransaccion: 1
    };
}

let state = crearEstadoInicial();

function crearMockDb() {
    let snapshotTx = null;

    const runQuery = async (sqlRaw, params = []) => {
        const sql = sqlRaw.replace(/\s+/g, ' ').trim();

        if (sql === 'BEGIN') {
            snapshotTx = JSON.stringify(state);
            return { rows: [], rowCount: 0 };
        }
        if (sql === 'COMMIT') {
            snapshotTx = null;
            return { rows: [], rowCount: 0 };
        }
        if (sql === 'ROLLBACK') {
            if (snapshotTx) {
                state = JSON.parse(snapshotTx);
                snapshotTx = null;
            }
            return { rows: [], rowCount: 0 };
        }

        // Auth middleware
        if (sql.includes('SELECT password_hash, estado_cuenta, fecha_vencimiento_acceso')) {
            const u = state.usuarios.find((x) => x.id === params[0]);
            return { rows: u ? [{ password_hash: u.password_hash, estado_cuenta: u.estado_cuenta, vencida: false }] : [], rowCount: u ? 1 : 0 };
        }

        // PUT /api/admin/usuarios/:id
        if (sql.startsWith('SELECT u.id, u.programa_id, r.nombre AS rol FROM usuarios u JOIN roles r ON r.id = u.rol_id WHERE u.id = $1')) {
            const u = state.usuarios.find((x) => x.id === params[0]);
            if (!u) return { rows: [], rowCount: 0 };
            const r = state.roles.find((x) => x.id === u.rol_id);
            return { rows: [{ id: u.id, programa_id: u.programa_id, rol: r.nombre }], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE usuarios SET nombre_completo = $2')) {
            const u = state.usuarios.find((x) => x.id === params[0]);
            if (u) {
                u.nombre_completo = params[1];
                u.email = params[2];
                u.programa_id = params[6];
                if (params[9]) u.password_hash = params[9];
            }
            return { rows: [], rowCount: u ? 1 : 0 };
        }

        // POST /api/admin/usuarios & lotes
        if (sql.startsWith('SELECT id, nombre FROM roles')) {
            return { rows: state.roles, rowCount: state.roles.length };
        }
        if (sql.startsWith('SELECT id FROM roles WHERE nombre = $1')) {
            const r = state.roles.find((x) => x.nombre === params[0]);
            return { rows: r ? [{ id: r.id }] : [], rowCount: r ? 1 : 0 };
        }
        if (sql === 'SELECT codigo, estado FROM periodos') {
            return { rows: state.periodos, rowCount: state.periodos.length };
        }
        if (sql === 'SELECT codigo, estado FROM periodos WHERE codigo = $1') {
            const p = state.periodos.find((x) => x.codigo === params[0]);
            return { rows: p ? [p] : [], rowCount: p ? 1 : 0 };
        }
        if (sql === 'SELECT id, nombre FROM programas') {
            return { rows: state.programas.map((p) => ({ id: p.id, nombre: p.nombre })), rowCount: state.programas.length };
        }
        if (sql.startsWith('SELECT 1 FROM usuarios WHERE LOWER(username) = $1')) {
            const existe = state.usuarios.some((x) => x.username.toLowerCase() === String(params[0]).toLowerCase());
            return { rows: existe ? [{ '?column?': 1 }] : [], rowCount: existe ? 1 : 0 };
        }
        if (sql.includes('WHERE LOWER(u.username) = ANY($1) OR LOWER(u.email) = ANY($2) OR u.documento = ANY($3)')) {
            const [users, emails, docs] = params;
            const rows = state.usuarios
                .filter((u) => users.includes(u.username.toLowerCase()) || emails.includes(u.email.toLowerCase()) || (u.documento && docs.includes(u.documento)))
                .map((u) => ({ ...u, rol: state.roles.find((r) => r.id === u.rol_id).nombre }));
            return { rows, rowCount: rows.length };
        }
        if (sql.startsWith('INSERT INTO usuarios')) {
            const id = Math.max(...state.usuarios.map((x) => x.id)) + 1;
            state.usuarios.push({
                id,
                username: params[0],
                password_hash: params[1],
                nombre_completo: params[2],
                email: params[3],
                rol_id: params[7],
                programa_id: params[8],
                estado_academico: 'ACTIVO',
                estado_cuenta: 'ACTIVO'
            });
            return { rows: [{ id }], rowCount: 1 };
        }

        // docenteValido & PUT /api/admin/asignaturas/:id
        if (sql.startsWith('SELECT u.id, u.estado_cuenta FROM usuarios u JOIN roles r ON r.id = u.rol_id WHERE u.id = $1')) {
            const docRol = state.roles.find((r) => r.nombre === 'Docente').id;
            const u = state.usuarios.find((x) => x.id === params[0] && x.rol_id === docRol);
            return { rows: u ? [{ id: u.id, estado_cuenta: u.estado_cuenta }] : [], rowCount: u ? 1 : 0 };
        }
        if (sql.startsWith('UPDATE asignaturas SET nombre = $2, docente_id = $3 WHERE id = $1')) {
            const a = state.asignaturas.find((x) => x.id === params[0]);
            if (a) {
                a.nombre = params[1];
                a.docente_id = params[2];
            }
            return { rows: [], rowCount: a ? 1 : 0 };
        }
        // POST /api/admin/asignaturas & academico/lote
        if (sql === 'SELECT nombre FROM asignaturas') {
            return { rows: state.asignaturas.map((a) => ({ nombre: a.nombre })), rowCount: state.asignaturas.length };
        }
        if (sql.startsWith('SELECT u.id, u.username, u.nombre_completo FROM usuarios u JOIN roles r ON r.id = u.rol_id WHERE r.nombre = \'Docente\'')) {
            const docRol = state.roles.find((r) => r.nombre === 'Docente').id;
            const rows = state.usuarios.filter((u) => u.rol_id === docRol);
            return { rows, rowCount: rows.length };
        }
        if (sql.includes('FROM asignaturas a') && sql.includes('AS cursos')) {
            const rows = state.asignaturas.map((a) => ({ ...a, cursos: null }));
            return { rows, rowCount: rows.length };
        }
        if (sql.includes("WHERE r.nombre = 'Estudiante' AND LOWER(u.username) = ANY($1)")) {
            const estRol = state.roles.find((r) => r.nombre === 'Estudiante').id;
            const rows = state.usuarios.filter((u) => u.rol_id === estRol && params[0].includes(u.username.toLowerCase()));
            return { rows, rowCount: rows.length };
        }
        if (sql === "SELECT estudiante_id, asignatura_id, periodo FROM matriculas WHERE estado = 'activa'") {
            const rows = state.matriculas.filter((m) => m.estado === 'activa');
            return { rows, rowCount: rows.length };
        }
        if (sql.startsWith('INSERT INTO asignaturas (nombre, docente_id)')) {
            const id = ++state.seqAsignatura;
            state.asignaturas.push({ id, nombre: params[0], docente_id: params[1] });
            return { rows: [{ id }], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO programa_asignaturas (programa_id, asignatura_id, nivel)')) {
            const [programaId, asignaturaId, nivel] = params;
            if (!state.programas.some((p) => p.id === Number(programaId))) {
                const err = new Error('FK programa_id inexistente');
                err.code = '23503';
                throw err;
            }
            state.programa_asignaturas.push({ programa_id: Number(programaId), asignatura_id: asignaturaId, nivel });
            return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO matriculas (estudiante_id, asignatura_id, periodo, estado) SELECT t.est, t.asig, t.per')) {
            const [ests, asigs, pers] = params;
            const inserted = [];
            for (let i = 0; i < ests.length; i++) {
                const id = ++state.seqMatricula;
                const row = { id, estudiante_id: ests[i], asignatura_id: asigs[i], periodo: pers[i], estado: 'activa' };
                state.matriculas.push(row);
                inserted.push(row);
            }
            return { rows: inserted, rowCount: inserted.length };
        }
        if (sql.startsWith('INSERT INTO auditoria_matriculas')) {
            state.auditoria_matriculas.push({
                usuario_id: params[0],
                accion: params[1],
                matricula_id: params[2],
                estudiante_id: params[3],
                asignatura_id: params[4],
                periodo: params[5]
            });
            return { rows: [], rowCount: 1 };
        }

        // POST /api/estudiantes/:id/modulos
        if (sql.includes('SELECT u.programa_id, u.estado_cuenta, u.estado_academico, p.unidad FROM usuarios u')) {
            const estRol = state.roles.find((r) => r.nombre === 'Estudiante').id;
            const u = state.usuarios.find((x) => x.id === params[0] && x.rol_id === estRol);
            if (!u) return { rows: [], rowCount: 0 };
            const p = state.programas.find((x) => x.id === u.programa_id);
            return { rows: [{ programa_id: u.programa_id, estado_cuenta: u.estado_cuenta, estado_academico: u.estado_academico, unidad: p?.unidad || null }], rowCount: 1 };
        }
        if (sql.startsWith('SELECT pa.nivel, a.nombre FROM programa_asignaturas pa JOIN asignaturas a ON a.id = pa.asignatura_id WHERE pa.programa_id = $1')) {
            const rows = state.programa_asignaturas
                .filter((pa) => pa.programa_id === params[0])
                .map((pa) => ({ nivel: pa.nivel, nombre: state.asignaturas.find((a) => a.id === pa.asignatura_id)?.nombre || '' }));
            return { rows, rowCount: rows.length };
        }
        if (sql === 'SELECT concepto FROM cartera_matriculas WHERE estudiante_id = $1') {
            const rows = state.cartera_matriculas
                .filter((c) => c.estudiante_id === params[0])
                .map((c) => ({ concepto: c.concepto }));
            return { rows, rowCount: rows.length };
        }
        if (sql.startsWith('INSERT INTO cartera_matriculas')) {
            const [estudiante_id, periodo, concepto, valor_total, desde, fecha_limite_pago] = params;
            const dup = state.cartera_matriculas.some((c) => c.estudiante_id === estudiante_id && c.periodo === periodo && c.concepto === concepto);
            if (dup) return { rows: [], rowCount: 0 };
            state.cartera_matriculas.push({ id: ++state.seqCartera, estudiante_id, periodo, concepto, valor_total, desde, fecha_limite_pago });
            return { rows: [], rowCount: 1 };
        }
        if (sql === 'SELECT id, concepto FROM cartera_matriculas WHERE id = $1 FOR UPDATE') {
            const m = state.cartera_matriculas.find((c) => c.id === params[0]);
            return { rows: m ? [{ id: m.id, concepto: m.concepto }] : [], rowCount: m ? 1 : 0 };
        }
        if (sql === 'SELECT COALESCE(SUM(monto), 0) AS abonado FROM abonos_matricula WHERE cartera_id = $1') {
            const abonado = state.abonos_matricula.filter((a) => a.cartera_id === params[0]).reduce((s, a) => s + a.monto, 0);
            return { rows: [{ abonado }], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE cartera_matriculas SET valor_total = COALESCE($2, valor_total)')) {
            const m = state.cartera_matriculas.find((c) => c.id === params[0]);
            if (m) {
                if (params[1] !== null) m.valor_total = params[1];
                if (params[2] !== null) m.fecha_limite_pago = params[2];
            }
            return { rows: m ? [{ id: m.id, concepto: m.concepto, valor_total: m.valor_total, fecha_limite_pago: m.fecha_limite_pago }] : [], rowCount: m ? 1 : 0 };
        }
        if (sql === 'DELETE FROM cartera_matriculas WHERE id = $1') {
            if (state.simularFkErrorModuloId === params[0]) {
                const err = new Error('violates foreign key constraint');
                err.code = '23503';
                throw err;
            }
            const idx = state.cartera_matriculas.findIndex((c) => c.id === params[0]);
            if (idx >= 0) state.cartera_matriculas.splice(idx, 1);
            return { rows: [], rowCount: idx >= 0 ? 1 : 0 };
        }

        // POST /api/estudiantes/:id/pagos & DELETE /api/pagos/:id
        if (sql === 'SELECT id, usuario_id FROM transacciones WHERE idempotency_key = $1') {
            const t = state.transacciones.find((x) => x.idempotency_key === params[0]);
            if (t) return { rows: [{ id: t.id, usuario_id: t.usuario_id }], rowCount: 1 };
            if (state.raceTx && state.raceTx.idempotency_key === params[0] && !snapshotTx) {
                return { rows: [{ id: state.raceTx.id, usuario_id: state.raceTx.usuario_id }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
        }
        if (sql.includes('FROM cartera_matriculas cm WHERE cm.estudiante_id = $1 ORDER BY cm.fecha_limite_pago, cm.id FOR UPDATE')) {
            const rows = state.cartera_matriculas
                .filter((c) => c.estudiante_id === params[0])
                .map((c) => {
                    const abonado = state.abonos_matricula.filter((a) => a.cartera_id === c.id).reduce((s, a) => s + a.monto, 0);
                    return { id: c.id, saldo: c.valor_total - abonado };
                });
            return { rows, rowCount: rows.length };
        }
        if (sql.startsWith('INSERT INTO transacciones')) {
            if (state.raceTx && params[6] && state.raceTx.idempotency_key === params[6]) {
                const err = new Error('duplicate key value violates unique constraint transacciones_idempotency_key_idx');
                err.code = '23505';
                throw err;
            }
            const id = ++state.seqTransaccion;
            state.transacciones.push({
                id, referencia_pago: params[0], usuario_id: params[1], monto: params[2], medio: params[3],
                registrado_por: params[4], nota: params[5], idempotency_key: params[6] || null,
                estado: 'ACCEPTED', tipo: 'MATRICULA', anulado_por: null, motivo_anulacion: null, detalle_anulado: null
            });
            return { rows: [{ id }], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO abonos_matricula')) {
            state.abonos_matricula.push({ cartera_id: params[0], monto: params[1], transaccion_id: params[2] });
            return { rows: [], rowCount: 1 };
        }
        if (sql === 'SELECT id, usuario_id, medio, estado, tipo FROM transacciones WHERE id = $1 FOR UPDATE') {
            const t = state.transacciones.find((x) => x.id === params[0]);
            return { rows: t ? [t] : [], rowCount: t ? 1 : 0 };
        }
        if (sql.includes('FROM abonos_matricula a JOIN cartera_matriculas cm ON cm.id = a.cartera_id WHERE a.transaccion_id = $1')) {
            const rows = state.abonos_matricula
                .filter((a) => a.transaccion_id === params[0])
                .map((a) => ({ concepto: state.cartera_matriculas.find((c) => c.id === a.cartera_id)?.concepto || '', monto: a.monto }));
            return { rows, rowCount: rows.length };
        }
        if (sql === 'DELETE FROM abonos_matricula WHERE transaccion_id = $1') {
            state.abonos_matricula = state.abonos_matricula.filter((a) => a.transaccion_id !== params[0]);
            return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE transacciones SET estado = 'ANULADO'")) {
            const t = state.transacciones.find((x) => x.id === params[0]);
            if (t) {
                t.estado = 'ANULADO';
                t.anulado_por = params[1];
                t.motivo_anulacion = params[2];
                t.detalle_anulado = JSON.parse(params[3]);
            }
            return { rows: [], rowCount: t ? 1 : 0 };
        }
        if (sql === 'UPDATE certificados SET activo = FALSE WHERE usuario_id = $1 AND activo = TRUE RETURNING id') {
            const rev = [];
            for (const c of state.certificados) {
                if (c.usuario_id === params[0] && c.activo) {
                    c.activo = false;
                    rev.push({ id: c.id });
                }
            }
            return { rows: rev, rowCount: rev.length };
        }

        // cuentaEditable & PUT /api/gerente/cuentas/:id/estado
        if (sql.includes('SELECT u.id, u.fecha_vencimiento_acceso, r.nombre AS rol')) {
            const u = state.usuarios.find((x) => x.id === params[0]);
            if (!u) return { rows: [], rowCount: 0 };
            const r = state.roles.find((x) => x.id === u.rol_id);
            return { rows: [{ id: u.id, fecha_vencimiento_acceso: u.fecha_vencimiento_acceso, rol: r.nombre, vencida: false }], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE usuarios SET estado_cuenta = 'INACTIVO_RETIRADO'")) {
            const u = state.usuarios.find((x) => x.id === params[0]);
            if (u) {
                u.estado_cuenta = 'INACTIVO_RETIRADO';
                u.motivo_estado = params[1];
                if (params[2] === 'Estudiante' && params[1] === 'Retiro voluntario') u.estado_academico = 'RETIRADO_DESERTOR';
                if (params[2] === 'Estudiante' && params[1] === 'Graduado') u.estado_academico = 'GRADUADO';
            }
            return { rows: [], rowCount: u ? 1 : 0 };
        }
        if (sql === 'SELECT COUNT(*)::int AS total FROM asignaturas WHERE docente_id = $1') {
            const total = state.asignaturas.filter((a) => a.docente_id === params[0]).length;
            return { rows: [{ total }], rowCount: 1 };
        }

        throw new Error(`SQL no mockeado en admin.test.js: ${sql}`);
    };

    const pool = {
        connect: async () => ({
            query: runQuery,
            release: () => {}
        })
    };

    return { query: runQuery, pool };
}

const dbPath = require.resolve('../db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: crearMockDb() };
const app = require('../server');

let server;
let baseUrl;
let admin1Token;

const crearToken = (u) => {
    const hc = crypto.createHash('sha256').update(u.password_hash).digest('base64url').slice(0, 16);
    const rol = state.roles.find((r) => r.id === u.rol_id).nombre;
    return jwt.sign({ id: u.id, username: u.username, nombre: u.nombre_completo, email: u.email, rol, cambiarClave: false, aceptarLegal: false, hc }, process.env.JWT_SECRET, { expiresIn: '1h' });
};

async function reqJson(ruta, { method = 'GET', token = admin1Token, body, headers = {} } = {}) {
    const res = await fetch(`${baseUrl}${ruta}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            ...headers
        },
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const data = await res.json();
    return { status: res.status, headers: res.headers, data };
}

async function reqExcel(ruta, buffer, token = admin1Token) {
    const res = await fetch(`${baseUrl}${ruta}`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/octet-stream',
            Authorization: `Bearer ${token}`
        },
        body: buffer
    });
    const data = await res.json();
    return { status: res.status, data };
}

async function crearExcelUsuarios(filas) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Usuarios');
    ws.addRow(['Usuario *', 'Nombre completo *', 'Correo *', 'Rol *', 'Tipo documento', 'Documento', 'Teléfono', 'Programa', 'Matricular en periodo', 'Clave']);
    filas.forEach((f) => ws.addRow(f));
    return Buffer.from(await wb.xlsx.writeBuffer());
}

async function crearExcelAcademico(filasMat) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Matrículas');
    ws.addRow(['Estudiante *', 'Nombre', 'Documento', 'Asignatura *', 'Curso', 'Docente', 'Periodo']);
    filasMat.forEach((f) => ws.addRow(f));
    return Buffer.from(await wb.xlsx.writeBuffer());
}

test.before(async () => {
    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
            baseUrl = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
    });
});

test.beforeEach(() => {
    state = crearEstadoInicial();
    admin1Token = crearToken(state.usuarios[0]);
});

test.after(async () => {
    await new Promise((resolve) => server.close(resolve));
});

test('1. PUT /api/admin/usuarios/:id bloquea editar o cambiar clave de otro Administrador', async () => {
    const res = await reqJson('/api/admin/usuarios/2', {
        method: 'PUT',
        body: { nombre_completo: 'Hack Admin', email: 'hack@t.co', nueva_clave: 'NuevaPassword123' }
    });
    assert.equal(res.status, 403);
    assert.match(res.data.message, /otro Administrador/i);
    assert.equal(state.usuarios[1].nombre_completo, 'Admin Dos');

    const okEst = await reqJson('/api/admin/usuarios/10', {
        method: 'PUT',
        body: { nombre_completo: 'Estudiante Editado', email: 'est1@t.co', programa_id: 1 }
    });
    assert.equal(okEst.status, 200);
    assert.equal(state.usuarios.find((u) => u.id === 10).nombre_completo, 'Estudiante Editado');
});

test('2. validarPersona rechaza nombre o correo > 100 caracteres (alineado con VARCHAR(100))', async () => {
    const largo101 = 'A'.repeat(101);
    const rNombre = await reqJson('/api/admin/usuarios', {
        method: 'POST',
        body: { username: 'nuevo1', password: 'Password123', rol: 'Estudiante', nombre_completo: largo101, email: 'nuevo1@t.co' }
    });
    assert.equal(rNombre.status, 400);
    assert.match(rNombre.data.message, /100 caracteres/);

    const rEmail = await reqJson('/api/admin/usuarios', {
        method: 'POST',
        body: { username: 'nuevo2', password: 'Password123', rol: 'Estudiante', nombre_completo: 'Nombre Valido', email: `${'a'.repeat(96)}@t.co` }
    });
    assert.equal(rEmail.status, 400);
    assert.match(rEmail.data.message, /100 caracteres/);
});

test('3. POST /api/admin/asignaturas valida espacios, longitud 2..150 y duplicados sin tildes/mayúsculas', async () => {
    const vacio = await reqJson('/api/admin/asignaturas', { method: 'POST', body: { nombre: '    ' } });
    assert.equal(vacio.status, 400);

    const larga = await reqJson('/api/admin/asignaturas', { method: 'POST', body: { nombre: 'X'.repeat(151) } });
    assert.equal(larga.status, 400);

    const dup = await reqJson('/api/admin/asignaturas', { method: 'POST', body: { nombre: '  informatica   1 y 2 ' } });
    assert.equal(dup.status, 409);

    const ok = await reqJson('/api/admin/asignaturas', { method: 'POST', body: { nombre: '  Ética   Profesional  ' } });
    assert.equal(ok.status, 201);
    assert.equal(state.asignaturas.at(-1).nombre, 'Ética Profesional');
});

test('4. POST /api/estudiantes/:id/modulos valida :id entero, estudiante ACTIVO y trunca concepto <= 80', async () => {
    const malId = await reqJson('/api/estudiantes/abc/modulos', { method: 'POST', body: { modulos: 1, desde: '2026-07' } });
    assert.equal(malId.status, 400);

    const inactivo = await reqJson('/api/estudiantes/11/modulos', { method: 'POST', body: { modulos: 1, desde: '2026-07' } });
    assert.equal(inactivo.status, 409);

    const okBelleza = await reqJson('/api/estudiantes/12/modulos', { method: 'POST', body: { modulos: 1, desde: '2026-07' } });
    assert.equal(okBelleza.status, 200);
    const creado = state.cartera_matriculas.at(-1);
    assert.ok(creado.concepto.length <= 80, `Concepto excedió 80 chars: ${creado.concepto.length}`);
    assert.ok(creado.concepto.startsWith('Mes 1: '));
});

test('5. PUT /api/gerente/cuentas/:id/estado valida motivos permitidos según rol', async () => {
    const motDocEnEst = await reqJson('/api/gerente/cuentas/10/estado', {
        method: 'PUT',
        body: { estado: 'INACTIVO_RETIRADO', motivo: 'Fin de contrato docente' }
    });
    assert.equal(motDocEnEst.status, 400);

    const motGradEnDoc = await reqJson('/api/gerente/cuentas/3/estado', {
        method: 'PUT',
        body: { estado: 'INACTIVO_RETIRADO', motivo: 'Graduado' }
    });
    assert.equal(motGradEnDoc.status, 400);

    const okDoc = await reqJson('/api/gerente/cuentas/3/estado', {
        method: 'PUT',
        body: { estado: 'INACTIVO_RETIRADO', motivo: 'Fin de contrato docente' }
    });
    assert.equal(okDoc.status, 200);
    assert.equal(state.usuarios[2].estado_cuenta, 'INACTIVO_RETIRADO');
});

test('6. POST /api/estudiantes/:id/pagos valida :id entero y permite pagar saldo a estudiante retirado', async () => {
    const malId = await reqJson('/api/estudiantes/no-id/pagos', {
        method: 'POST',
        body: { monto: 50000, medio: 'Efectivo' }
    });
    assert.equal(malId.status, 400);

    // Estudiante retirado con deuda pendiente sí puede pagar en caja
    const retiradoConDeuda = await reqJson('/api/estudiantes/11/pagos', {
        method: 'POST',
        body: { monto: 50000, medio: 'Efectivo' }
    });
    assert.equal(retiradoConDeuda.status, 200);
    assert.equal(state.transacciones.length, 1);
    assert.equal(state.abonos_matricula.length, 1);
});

test('7. Lotes Excel rechazan periodo cerrado o inexistente sin guardar cambios', async () => {
    const bufUsuarios = await crearExcelUsuarios([
        ['nuevo_cerrado', 'Usuario Cerrado', 'cerrado@t.co', 'Estudiante', 'CC', '9001', '', 'Auxiliar Administrativo', '2026-A', ''],
        ['nuevo_inex', 'Usuario Inex', 'inex@t.co', 'Estudiante', 'CC', '9002', '', 'Auxiliar Administrativo', '2099-A', '']
    ]);
    const resU = await reqExcel('/api/admin/usuarios/lote?confirmar=1', bufUsuarios);
    assert.equal(resU.status, 200);
    assert.equal(resU.data.confirmado, false);
    assert.equal(resU.data.resumen.errores, 2);
    assert.match(resU.data.filas[0].errores[0], /cerrado/i);
    assert.match(resU.data.filas[1].errores[0], /no existe/i);

    const bufAcad = await crearExcelAcademico([
        ['est_activo', '', '', 'Informática 1 y 2', '', '', '2026-A'],
        ['est_activo', '', '', 'Informática 1 y 2', '', '', '2099-B']
    ]);
    const resA = await reqExcel('/api/admin/academico/lote?confirmar=1', bufAcad);
    assert.equal(resA.status, 200);
    assert.equal(resA.data.confirmado, false);
    assert.equal(resA.data.resumen.matriculas.errores, 2);
    assert.match(resA.data.matriculas[0].errores[0], /cerrado/i);
    assert.match(resA.data.matriculas[1].errores[0], /no existe/i);
});

test('8. academico/lote permite matricular misma asignatura en otro periodo abierto y audita', async () => {
    // est_activo ya tiene Informática 1 y 2 en 2026-A; debe permitir matricularla en 2026-B
    const buf = await crearExcelAcademico([
        ['est_activo', '', '', 'Informática 1 y 2', '', '', '2026-B']
    ]);
    const res = await reqExcel('/api/admin/academico/lote?confirmar=1', buf);
    assert.equal(res.status, 201);
    assert.equal(res.data.confirmado, true);
    assert.ok(state.matriculas.some((m) => m.estudiante_id === 10 && m.asignatura_id === 101 && m.periodo === '2026-B'));
    assert.ok(state.auditoria_matriculas.some((a) => a.accion === 'matriculada' && a.estudiante_id === 10 && a.periodo === '2026-B'));
});

test('9. POST /api/admin/asignaturas hace rollback si falla el INSERT en programa_asignaturas', async () => {
    const totalAntes = state.asignaturas.length;
    const res = await reqJson('/api/admin/asignaturas', {
        method: 'POST',
        body: { nombre: 'Asignatura Rollback', programa_id: 9999, nivel: 1 }
    });
    assert.equal(res.status, 400);
    assert.equal(state.asignaturas.length, totalAntes);
    assert.equal(state.asignaturas.some((a) => a.nombre === 'Asignatura Rollback'), false);
});

test('10. POST /api/estudiantes/:id/modulos calcula desde_modulo automático sin duplicar Mes 1..N', async () => {
    const r1 = await reqJson('/api/estudiantes/12/modulos', { method: 'POST', body: { modulos: 1, desde: '2026-06' } });
    assert.equal(r1.status, 200);
    assert.ok(state.cartera_matriculas.at(-1).concepto.startsWith('Mes 1: '));

    // En otro periodo (2026-B) sin enviar desde_modulo, debe seguir con Mes 2
    const r2 = await reqJson('/api/estudiantes/12/modulos', { method: 'POST', body: { modulos: 1, desde: '2026-07' } });
    assert.equal(r2.status, 200);
    assert.equal(state.cartera_matriculas.at(-1).concepto, 'Mes 2: Bioseguridad y limpieza facial');
});

test('11. PATCH y DELETE /api/modulos/:id permiten editar/borrar con $0 abonado y devuelven 409 si tiene abonos', async () => {
    // Módulo 50 tiene $0 abonado -> se puede editar
    const okEdit = await reqJson('/api/modulos/50', {
        method: 'PATCH',
        body: { valor: 120000, fecha_limite_pago: '2026-07-20' }
    });
    assert.equal(okEdit.status, 200);
    assert.equal(okEdit.data.modulo.valor_total, 120000);

    // Abonar $50.000 al módulo 50 -> ahora editar y borrar deben devolver 409
    await reqJson('/api/estudiantes/10/pagos', { method: 'POST', body: { monto: 50000, medio: 'Efectivo' } });
    const editConAbono = await reqJson('/api/modulos/50', { method: 'PATCH', body: { valor: 90000 } });
    assert.equal(editConAbono.status, 409);
    const delConAbono = await reqJson('/api/modulos/50', { method: 'DELETE' });
    assert.equal(delConAbono.status, 409);

    // Módulo 51 tiene $0 abonado -> se puede eliminar
    const okDel = await reqJson('/api/modulos/51', { method: 'DELETE' });
    assert.equal(okDel.status, 200);
    assert.equal(state.cartera_matriculas.some((c) => c.id === 51), false);
});

test('12. POST /api/estudiantes/:id/pagos respeta Idempotency-Key sin duplicar abono', async () => {
    const hdr = { 'Idempotency-Key': 'pago-caja-unico-001' };
    const r1 = await reqJson('/api/estudiantes/10/pagos', { method: 'POST', headers: hdr, body: { monto: 40000, medio: 'Nequi' } });
    assert.equal(r1.status, 200);
    assert.equal(state.transacciones.length, 1);

    const r2 = await reqJson('/api/estudiantes/10/pagos', { method: 'POST', headers: hdr, body: { monto: 40000, medio: 'Nequi' } });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('idempotent-replayed'), 'true');
    assert.equal(r2.data.recibo, r1.data.recibo);
    assert.equal(state.transacciones.length, 1);
    assert.equal(state.abonos_matricula.length, 1);
});

test('13. DELETE /api/pagos/:id exige motivo, conserva detalle_anulado y revoca certificado activo', async () => {
    await reqJson('/api/estudiantes/10/pagos', { method: 'POST', body: { monto: 100000, medio: 'Efectivo' } });
    const txId = state.transacciones[0].id;

    const sinMotivo = await reqJson(`/api/pagos/${txId}`, { method: 'DELETE', body: {} });
    assert.equal(sinMotivo.status, 400);

    const okAnular = await reqJson(`/api/pagos/${txId}`, {
        method: 'DELETE',
        body: { motivo: 'Error de digitación en caja' }
    });
    assert.equal(okAnular.status, 200);
    assert.equal(okAnular.data.certificado_revocado, true);

    const tx = state.transacciones[0];
    assert.equal(tx.estado, 'ANULADO');
    assert.equal(tx.anulado_por, 1);
    assert.equal(tx.motivo_anulacion, 'Error de digitación en caja');
    assert.deepEqual(tx.detalle_anulado, [{ concepto: 'Módulo julio 2026', monto: 100000 }]);
    assert.equal(state.abonos_matricula.length, 0);
    assert.equal(state.certificados[0].activo, false);
});

test('14. DELETE /api/pagos/:id devuelve 409 si el pago ya estaba ANULADO sin sobrescribir motivo', async () => {
    await reqJson('/api/estudiantes/10/pagos', { method: 'POST', body: { monto: 50000, medio: 'Efectivo' } });
    const txId = state.transacciones[0].id;

    const r1 = await reqJson(`/api/pagos/${txId}`, { method: 'DELETE', body: { motivo: 'Motivo original' } });
    assert.equal(r1.status, 200);

    const r2 = await reqJson(`/api/pagos/${txId}`, { method: 'DELETE', body: { motivo: 'Segundo intento' } });
    assert.equal(r2.status, 409);
    assert.equal(state.transacciones[0].motivo_anulacion, 'Motivo original');
});

test('15. DELETE /api/modulos/:id captura Postgres 23503 como 409', async () => {
    state.simularFkErrorModuloId = 51;
    const res = await reqJson('/api/modulos/51', { method: 'DELETE' });
    assert.equal(res.status, 409);
});

test('16. POST /api/estudiantes/:id/pagos maneja Idempotency-Key vacío, >100 chars y carrera 23505', async () => {
    const muyLarga = await reqJson('/api/estudiantes/10/pagos', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'k'.repeat(101) },
        body: { monto: 10000, medio: 'Efectivo' }
    });
    assert.equal(muyLarga.status, 400);

    // Espacios vacíos se normalizan a null
    const vacia = await reqJson('/api/estudiantes/10/pagos', {
        method: 'POST',
        headers: { 'Idempotency-Key': '   ' },
        body: { monto: 10000, medio: 'Efectivo' }
    });
    assert.equal(vacia.status, 200);
    assert.equal(state.transacciones.at(-1).idempotency_key, null);

    // Carrera 23505 simultánea devuelve el recibo existente con Idempotent-Replayed
    state.raceTx = { id: 777, usuario_id: 10, idempotency_key: 'race-key-1' };
    const race = await reqJson('/api/estudiantes/10/pagos', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'race-key-1' },
        body: { monto: 20000, medio: 'Nequi' }
    });
    assert.equal(race.status, 200);
    assert.equal(race.headers.get('idempotent-replayed'), 'true');
    assert.equal(race.data.recibo, 777);
});

test('17. POST /api/estudiantes/:id/modulos no colisiona tras eliminar un módulo intermedio', async () => {
    // Crear Mes 1, Mes 2, Mes 3
    await reqJson('/api/estudiantes/12/modulos', { method: 'POST', body: { modulos: 3, desde: '2026-01' } });
    const mod2 = state.cartera_matriculas.find((c) => c.estudiante_id === 12 && c.concepto.startsWith('Mes 2:'));
    assert.ok(mod2);

    // Eliminar el módulo intermedio (Mes 2)
    const del = await reqJson(`/api/modulos/${mod2.id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);

    // Crear 1 nuevo módulo sin desde_modulo -> debe crear Mes 4 (no colisionar con Mes 3)
    const sig = await reqJson('/api/estudiantes/12/modulos', { method: 'POST', body: { modulos: 1, desde: '2026-04' } });
    assert.equal(sig.status, 200);
    assert.equal(state.cartera_matriculas.at(-1).concepto, 'Mes 4: Pestañas');
});

test('18. docenteValido rechaza con 409 a un docente inactivo en POST y PUT /api/admin/asignaturas', async () => {
    const postInac = await reqJson('/api/admin/asignaturas', {
        method: 'POST',
        body: { nombre: 'Nueva Materia Bloque 3', docente_id: 4 }
    });
    assert.equal(postInac.status, 409);
    assert.match(postInac.data.message, /inactivo/i);

    const putInac = await reqJson('/api/admin/asignaturas/101', {
        method: 'PUT',
        body: { nombre: 'Informática 1 y 2', docente_id: 4 }
    });
    assert.equal(putInac.status, 409);

    const putOk = await reqJson('/api/admin/asignaturas/101', {
        method: 'PUT',
        body: { nombre: 'Informática 1 y 2', docente_id: 3 }
    });
    assert.equal(putOk.status, 200);
});

test('19. PUT /api/admin/usuarios/:id registra cambio_programa en auditoria_matriculas solo si cambia programa_id', async () => {
    // Sin cambio de programa_id (est_activo tiene programa_id: 1)
    const sinCambio = await reqJson('/api/admin/usuarios/10', {
        method: 'PUT',
        body: { nombre_completo: 'Estudiante Activo', email: 'est1@t.co', programa_id: 1 }
    });
    assert.equal(sinCambio.status, 200);
    assert.equal(state.auditoria_matriculas.filter((a) => a.accion === 'cambio_programa').length, 0);

    // Con cambio de programa_id (1 -> 2)
    const conCambio = await reqJson('/api/admin/usuarios/10', {
        method: 'PUT',
        body: { nombre_completo: 'Estudiante Activo', email: 'est1@t.co', programa_id: 2 }
    });
    assert.equal(conCambio.status, 200);
    const logs = state.auditoria_matriculas.filter((a) => a.accion === 'cambio_programa' && a.estudiante_id === 10);
    assert.equal(logs.length, 1);
});

test('20. PUT /api/gerente/cuentas/:id/estado exige confirmar_graduado y avisa asignaturas al inactivar docente', async () => {
    const sinConfirm = await reqJson('/api/gerente/cuentas/10/estado', {
        method: 'PUT',
        body: { estado: 'INACTIVO_RETIRADO', motivo: 'Graduado' }
    });
    assert.equal(sinConfirm.status, 409);
    assert.equal(state.usuarios.find((u) => u.id === 10).estado_academico, 'ACTIVO');

    const conConfirm = await reqJson('/api/gerente/cuentas/10/estado', {
        method: 'PUT',
        body: { estado: 'INACTIVO_RETIRADO', motivo: 'Graduado', confirmar_graduado: true }
    });
    assert.equal(conConfirm.status, 200);
    assert.equal(state.usuarios.find((u) => u.id === 10).estado_academico, 'GRADUADO');

    // Docente 3 tiene 5 asignaturas asignadas
    const inacDoc = await reqJson('/api/gerente/cuentas/3/estado', {
        method: 'PUT',
        body: { estado: 'INACTIVO_RETIRADO', motivo: 'Fin de contrato docente' }
    });
    assert.equal(inacDoc.status, 200);
    assert.equal(inacDoc.data.asignaturas_afectadas, 5);
    assert.match(inacDoc.data.message, /5 asignatura\(s\)/);
});
