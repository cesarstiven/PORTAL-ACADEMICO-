const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'test-secret-cepdeco-2026';

// Estado inicial en memoria para mock de PostgreSQL
function crearEstadoInicial() {
    return {
        seqMatricula: 10,
        seqAuditoria: 1,
        roles: [
            { id: 1, nombre: 'Estudiante' },
            { id: 2, nombre: 'Docente' },
            { id: 3, nombre: 'Administrador' }
        ],
        programas: [
            { id: 1, nombre: 'Auxiliar Administrativo', resolucion: '007778', tipo: 'TECNICO', duracion_meses: 18, unidad: 'semestre' },
            { id: 2, nombre: 'Auxiliar en Enfermería', resolucion: '011689', tipo: 'TECNICO', duracion_meses: 18, unidad: 'semestre' }
        ],
        usuarios: [
            { id: 1, username: 'admin', password_hash: 'h1', nombre_completo: 'Admin Test', email: 'a@t.co', rol_id: 3, programa_id: null, estado_academico: 'ACTIVO', estado_cuenta: 'ACTIVO', tipo_documento: 'CC', documento: '100', jornada: null, municipio: null, motivo_estado: 'Vigente' },
            { id: 2, username: 'docente1', password_hash: 'h2', nombre_completo: 'Docente Uno', email: 'd@t.co', rol_id: 2, programa_id: null, estado_academico: 'ACTIVO', estado_cuenta: 'ACTIVO', tipo_documento: 'CC', documento: '200', jornada: null, municipio: null, motivo_estado: 'Vigente' },
            { id: 10, username: 'est1', password_hash: 'h3', nombre_completo: 'Ana Activa', email: 'e1@t.co', rol_id: 1, programa_id: 1, estado_academico: 'ACTIVO', estado_cuenta: 'ACTIVO', tipo_documento: 'CC', documento: '1001', jornada: 'Mañana', municipio: 'Valledupar', motivo_estado: 'Periodo vigente' },
            { id: 11, username: 'est2', password_hash: 'h4', nombre_completo: 'Luis Retirado', email: 'e2@t.co', rol_id: 1, programa_id: 1, estado_academico: 'RETIRADO_DESERTOR', estado_cuenta: 'ACTIVO', tipo_documento: 'CC', documento: '1002', jornada: 'Mañana', municipio: 'Valledupar', motivo_estado: 'Retiro' },
            { id: 12, username: 'est3', password_hash: 'h5', nombre_completo: 'Sofia Inactiva', email: 'e3@t.co', rol_id: 1, programa_id: 1, estado_academico: 'ACTIVO', estado_cuenta: 'INACTIVO_RETIRADO', tipo_documento: 'CC', documento: '1003', jornada: 'Mañana', municipio: 'Valledupar', motivo_estado: 'Vencida' },
            { id: 13, username: 'est4', password_hash: 'h6', nombre_completo: 'Carlos Activo', email: 'e4@t.co', rol_id: 1, programa_id: 1, estado_academico: 'ACTIVO', estado_cuenta: 'ACTIVO', tipo_documento: 'CC', documento: '1004', jornada: 'Tarde', municipio: 'Agustín Codazzi', motivo_estado: 'Periodo vigente' }
        ],
        asignaturas: [
            { id: 101, nombre: 'Informática 1 y 2', docente_id: 2 },
            { id: 102, nombre: 'Servicio al Cliente', docente_id: 2 },
            { id: 103, nombre: 'Contabilidad Básica', docente_id: 2 },
            { id: 201, nombre: 'Anatomía Humana', docente_id: 2 }, // de programa 2 (ajeno a programa 1)
            { id: 301, nombre: 'Ética General', docente_id: 2 } // sin filas en programa_asignaturas (general)
        ],
        programa_asignaturas: [
            { programa_id: 1, asignatura_id: 101, nivel: 1 },
            { programa_id: 1, asignatura_id: 102, nivel: 1 },
            { programa_id: 1, asignatura_id: 103, nivel: 2 },
            { programa_id: 2, asignatura_id: 201, nivel: 1 }
        ],
        periodos: [
            { codigo: '2026-B', estado: 'abierto', creado_en: new Date().toISOString(), cerrado_en: null },
            { codigo: '2026-A', estado: 'cerrado', creado_en: new Date().toISOString(), cerrado_en: new Date().toISOString() }
        ],
        matriculas: [
            // est1 ya aprobó 102 en 2026-A
            { id: 1, estudiante_id: 10, asignatura_id: 102, periodo: '2026-A', estado: 'activa', fecha_retiro: null, motivo_retiro: null },
            // est1 tiene 103 en 2026-B con notas (para probar retiro lógico)
            { id: 2, estudiante_id: 10, asignatura_id: 103, periodo: '2026-B', estado: 'activa', fecha_retiro: null, motivo_retiro: null }
        ],
        calificaciones: [
            { id: 1, matricula_id: 1, corte: 1, nota: '4.00' },
            { id: 2, matricula_id: 1, corte: 2, nota: '4.20' },
            { id: 3, matricula_id: 1, corte: 3, nota: '4.50' },
            { id: 4, matricula_id: 2, corte: 1, nota: '3.50' }
        ],
        asistencias: [
            { id: 1, matricula_id: 2, semana: 1, estado: 'ASISTIO' }
        ],
        auditoria_matriculas: []
    };
}

let state = crearEstadoInicial();

function crearMockDb() {
    const runQuery = async (sqlRaw, params = []) => {
        const sql = sqlRaw.replace(/\s+/g, ' ').trim();

        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
        if (sql.startsWith('CREATE TABLE IF NOT EXISTS asistencias')) return { rows: [], rowCount: 0 };

        // Auth middleware
        if (sql.includes('SELECT password_hash, estado_cuenta, fecha_vencimiento_acceso')) {
            const u = state.usuarios.find((x) => x.id === params[0]);
            return { rows: u ? [{ password_hash: u.password_hash, estado_cuenta: u.estado_cuenta, vencida: false }] : [], rowCount: u ? 1 : 0 };
        }

        // GET /api/admin/estudiantes
        if (sql.includes('SELECT u.id, u.username, u.nombre_completo, u.tipo_documento, u.documento') && sql.includes('FROM usuarios u')) {
            const estRol = state.roles.find((r) => r.nombre === 'Estudiante').id;
            let list = state.usuarios.filter((u) => u.rol_id === estRol);
            if (sql.includes("u.estado_cuenta = 'ACTIVO'")) {
                list = list.filter((u) => u.estado_cuenta === 'ACTIVO' && u.estado_academico === 'ACTIVO');
            }
            if (params.length) {
                const needle = String(params[0]).replace(/%/g, '').toLowerCase();
                list = list.filter((u) =>
                    u.nombre_completo.toLowerCase().includes(needle) ||
                    u.username.toLowerCase().includes(needle) ||
                    String(u.documento || '').includes(needle)
                );
            }
            return {
                rows: list.map((u) => {
                    const prog = state.programas.find((p) => p.id === u.programa_id);
                    return { ...u, programa: prog?.nombre || null, programa_unidad: prog?.unidad || null };
                }),
                rowCount: list.length
            };
        }

        // Avance en lote para GET /api/admin/estudiantes (pa.nivel)
        if (sql.includes('pa.nivel') && sql.includes('JOIN programa_asignaturas pa')) {
            const estIds = params[0] || [];
            const rows = [];
            for (const m of state.matriculas) {
                if (!estIds.includes(m.estudiante_id) || m.estado !== 'activa') continue;
                const u = state.usuarios.find((x) => x.id === m.estudiante_id);
                const pa = state.programa_asignaturas.find((x) => x.programa_id === u?.programa_id && x.asignatura_id === m.asignatura_id);
                if (!pa) continue;
                const cals = state.calificaciones.filter((c) => c.matricula_id === m.id);
                const c = (n) => cals.find((x) => x.corte === n)?.nota ?? null;
                rows.push({
                    estudiante_id: m.estudiante_id,
                    asignatura_id: m.asignatura_id,
                    periodo: m.periodo,
                    estado: m.estado,
                    nivel: pa.nivel,
                    c1: c(1), c2: c(2), c3: c(3)
                });
            }
            return { rows, rowCount: rows.length };
        }

        // GET /api/admin/periodos
        if (sql.includes('FROM periodos p') && sql.includes('ORDER BY p.codigo DESC')) {
            const rows = [...state.periodos]
                .sort((a, b) => b.codigo.localeCompare(a.codigo))
                .map((p) => ({
                    ...p,
                    matriculas_activas: state.matriculas.filter((m) => m.periodo === p.codigo && m.estado === 'activa').length
                }));
            return { rows, rowCount: rows.length };
        }

        // verificarPeriodoAbierto / PATCH lock
        if (sql.startsWith('SELECT codigo, estado FROM periodos WHERE codigo = $1')) {
            const p = state.periodos.find((x) => x.codigo === params[0]);
            return { rows: p ? [{ codigo: p.codigo, estado: p.estado }] : [], rowCount: p ? 1 : 0 };
        }

        // POST /api/admin/periodos
        if (sql.startsWith('INSERT INTO periodos (codigo, estado, cerrado_en)')) {
            if (state.periodos.some((x) => x.codigo === params[0])) {
                throw Object.assign(new Error('duplicate'), { code: '23505' });
            }
            const nuevo = {
                codigo: params[0],
                estado: params[1],
                creado_en: new Date().toISOString(),
                cerrado_en: params[1] === 'cerrado' ? new Date().toISOString() : null
            };
            state.periodos.push(nuevo);
            return { rows: [nuevo], rowCount: 1 };
        }

        // PATCH /api/admin/periodos/:codigo
        if (sql.includes("FROM periodos WHERE estado = 'abierto' AND codigo <> $1")) {
            const total = state.periodos.filter((p) => p.estado === 'abierto' && p.codigo !== params[0]).length;
            return { rows: [{ total }], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE periodos SET estado = $2')) {
            const p = state.periodos.find((x) => x.codigo === params[0]);
            if (!p) return { rows: [], rowCount: 0 };
            p.estado = params[1];
            p.cerrado_en = params[1] === 'cerrado' ? new Date().toISOString() : null;
            return { rows: [p], rowCount: 1 };
        }

        // Auditoría
        if (sql.startsWith('INSERT INTO auditoria_matriculas')) {
            state.auditoria_matriculas.push({
                id: state.seqAuditoria++,
                usuario_id: params[0],
                accion: params[1],
                matricula_id: params[2],
                estudiante_id: params[3],
                asignatura_id: params[4],
                periodo: params[5],
                motivo: params[6],
                snapshot: params[7] ? JSON.parse(params[7]) : null,
                creado_en: new Date().toISOString()
            });
            return { rows: [], rowCount: 1 };
        }

        // validarAsignaturasParaPrograma
        if (sql.includes('AS tiene_programas') && sql.includes('FROM asignaturas a')) {
            const [ids, progId] = params;
            const rows = state.asignaturas
                .filter((a) => ids.includes(a.id))
                .map((a) => ({
                    id: a.id,
                    nombre: a.nombre,
                    tiene_programas: state.programa_asignaturas.some((pa) => pa.asignatura_id === a.id),
                    en_programa: state.programa_asignaturas.some((pa) => pa.asignatura_id === a.id && pa.programa_id === progId)
                }));
            return { rows, rowCount: rows.length };
        }

        // Estudiante lookup (individual o masiva)
        if (sql.includes('SELECT u.id, u.nombre_completo, u.programa_id, u.estado_cuenta, u.estado_academico FROM usuarios u')) {
            const estRol = state.roles.find((r) => r.nombre === 'Estudiante').id;
            const rows = Array.isArray(params[0])
                ? state.usuarios.filter((u) => params[0].includes(u.id) && u.rol_id === estRol)
                : state.usuarios.filter((u) => u.id === params[0] && u.rol_id === estRol);
            return { rows, rowCount: rows.length };
        }

        // GET /api/admin/matriculas/estudiante/:id
        if (sql.includes('u.jornada, u.municipio, u.estado_academico, u.estado_cuenta, u.motivo_estado FROM usuarios u')) {
            const estRol = state.roles.find((r) => r.nombre === 'Estudiante').id;
            const u = state.usuarios.find((x) => x.id === params[0] && x.rol_id === estRol);
            if (!u) return { rows: [], rowCount: 0 };
            const p = state.programas.find((pr) => pr.id === u.programa_id);
            return {
                rows: [{
                    ...u,
                    programa: p?.nombre || null,
                    programa_tipo: p?.tipo || null,
                    programa_unidad: p?.unidad || null
                }],
                rowCount: 1
            };
        }

        // Programas lookup
        if (sql === 'SELECT nombre FROM programas WHERE id = $1' || sql === 'SELECT id, nombre FROM programas WHERE id = $1') {
            const p = state.programas.find((x) => x.id === params[0]);
            return { rows: p ? [p] : [], rowCount: p ? 1 : 0 };
        }

        // programa_asignaturas
        if (sql === 'SELECT asignatura_id AS id FROM programa_asignaturas WHERE programa_id = $1 AND nivel = $2') {
            const rows = state.programa_asignaturas
                .filter((pa) => pa.programa_id === params[0] && pa.nivel === params[1])
                .map((pa) => ({ id: pa.asignatura_id }));
            return { rows, rowCount: rows.length };
        }
        if (sql === 'SELECT asignatura_id, nivel FROM programa_asignaturas WHERE programa_id = $1') {
            const rows = state.programa_asignaturas
                .filter((pa) => pa.programa_id === params[0])
                .map((pa) => ({ asignatura_id: pa.asignatura_id, nivel: pa.nivel }));
            return { rows, rowCount: rows.length };
        }

        // UPDATE usuarios SET programa_id
        if (sql === 'UPDATE usuarios SET programa_id = $2 WHERE id = $1') {
            const u = state.usuarios.find((x) => x.id === params[0]);
            if (u) u.programa_id = params[1];
            return { rows: [], rowCount: u ? 1 : 0 };
        }

        // Historial de notas (individual, estudiante/:id, masiva)
        if (sql.includes('FROM matriculas m') && sql.includes('MAX(CASE WHEN c.corte = 1 THEN c.nota END) AS c1')) {
            let mats = state.matriculas;
            if (sql.includes('WHERE m.estudiante_id = $1 AND m.asignatura_id = ANY($2::int[])')) {
                mats = mats.filter((m) => m.estudiante_id === params[0] && params[1].includes(m.asignatura_id) && m.estado === 'activa');
            } else if (sql.includes('WHERE m.estudiante_id = ANY($1::int[]) AND m.asignatura_id = ANY($2::int[])')) {
                mats = mats.filter((m) => params[0].includes(m.estudiante_id) && params[1].includes(m.asignatura_id) && m.estado === 'activa');
            } else if (sql.includes('WHERE m.estudiante_id = $1')) {
                mats = mats.filter((m) => m.estudiante_id === params[0]);
            }
            const rows = mats.map((m) => {
                const asig = state.asignaturas.find((a) => a.id === m.asignatura_id);
                const doc = state.usuarios.find((u) => u.id === asig?.docente_id);
                const cals = state.calificaciones.filter((c) => c.matricula_id === m.id);
                const c = (n) => cals.find((x) => x.corte === n)?.nota ?? null;
                return {
                    id: m.id,
                    estudiante_id: m.estudiante_id,
                    asignatura_id: m.asignatura_id,
                    periodo: m.periodo,
                    estado: m.estado,
                    fecha_retiro: m.fecha_retiro,
                    motivo_retiro: m.motivo_retiro,
                    asignatura: asig?.nombre || '',
                    docente: doc?.nombre_completo || null,
                    c1: c(1), c2: c(2), c3: c(3),
                    notas_count: cals.length,
                    asistencias_count: state.asistencias.filter((x) => x.matricula_id === m.id).length
                };
            });
            return { rows, rowCount: rows.length };
        }

        // GET /api/notas (estudiante) - debe ignorar retiradas
        if (sql.includes('SELECT a.id, a.nombre, m.periodo') && sql.includes("m.estado = 'activa'")) {
            const mats = state.matriculas.filter((m) => m.estudiante_id === params[0] && m.estado === 'activa');
            const rows = mats.map((m) => {
                const asig = state.asignaturas.find((a) => a.id === m.asignatura_id);
                const cals = state.calificaciones.filter((c) => c.matricula_id === m.id);
                const c = (n) => cals.find((x) => x.corte === n)?.nota ?? null;
                return { id: asig.id, nombre: asig.nombre, periodo: m.periodo, c1: c(1), c2: c(2), c3: c(3) };
            });
            return { rows, rowCount: rows.length };
        }

        // Existentes en matriculas (individual y masiva)
        if (sql.includes('SELECT id, asignatura_id, estado FROM matriculas WHERE estudiante_id = $1')) {
            const rows = state.matriculas
                .filter((m) => m.estudiante_id === params[0] && params[1].includes(m.asignatura_id) && m.periodo === params[2])
                .map((m) => ({ id: m.id, asignatura_id: m.asignatura_id, estado: m.estado }));
            return { rows, rowCount: rows.length };
        }
        if (sql.includes('SELECT id, estudiante_id, asignatura_id, estado FROM matriculas WHERE estudiante_id = ANY($1::int[])')) {
            const rows = state.matriculas
                .filter((m) => params[0].includes(m.estudiante_id) && params[1].includes(m.asignatura_id) && m.periodo === params[2])
                .map((m) => ({ id: m.id, estudiante_id: m.estudiante_id, asignatura_id: m.asignatura_id, estado: m.estado }));
            return { rows, rowCount: rows.length };
        }

        // INSERT matriculas (con reactivación en ON CONFLICT)
        if (sql.startsWith("INSERT INTO matriculas (estudiante_id, asignatura_id, periodo, estado)")) {
            const [estId, asigId, periodo] = params;
            let ex = state.matriculas.find((m) => m.estudiante_id === estId && m.asignatura_id === asigId && m.periodo === periodo);
            if (ex) {
                ex.estado = 'activa';
                ex.fecha_retiro = null;
                ex.motivo_retiro = null;
            } else {
                ex = { id: state.seqMatricula++, estudiante_id: estId, asignatura_id: asigId, periodo, estado: 'activa', fecha_retiro: null, motivo_retiro: null };
                state.matriculas.push(ex);
            }
            return { rows: [{ id: ex.id }], rowCount: 1 };
        }

        // UPDATE matriculas reactivar / retirar
        if (sql.startsWith("UPDATE matriculas SET estado = 'activa'")) {
            const m = state.matriculas.find((x) => x.id === params[0]);
            if (!m) return { rows: [], rowCount: 0 };
            m.estado = 'activa';
            m.fecha_retiro = null;
            m.motivo_retiro = null;
            return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith("UPDATE matriculas SET estado = 'retirada'")) {
            const m = state.matriculas.find((x) => x.id === params[0]);
            if (!m) return { rows: [], rowCount: 0 };
            m.estado = 'retirada';
            m.fecha_retiro = new Date().toISOString();
            m.motivo_retiro = params[1];
            return { rows: [], rowCount: 1 };
        }

        // Lookup matrícula para retirar
        if (sql.includes('SELECT m.id, m.estudiante_id, m.asignatura_id, m.periodo, m.estado') && sql.includes('WHERE m.id = $1')) {
            const m = state.matriculas.find((x) => x.id === params[0]);
            if (!m) return { rows: [], rowCount: 0 };
            const asig = state.asignaturas.find((a) => a.id === m.asignatura_id);
            const est = state.usuarios.find((u) => u.id === m.estudiante_id);
            return {
                rows: [{ ...m, asignatura: asig?.nombre || '', estudiante: est?.nombre_completo || '' }],
                rowCount: 1
            };
        }

        // Conteos calificaciones / asistencias
        if (sql === 'SELECT COUNT(*)::int AS total FROM calificaciones WHERE matricula_id = $1') {
            return { rows: [{ total: state.calificaciones.filter((c) => c.matricula_id === params[0]).length }], rowCount: 1 };
        }
        if (sql === 'SELECT COUNT(*)::int AS total FROM asistencias WHERE matricula_id = $1') {
            return { rows: [{ total: state.asistencias.filter((a) => a.matricula_id === params[0]).length }], rowCount: 1 };
        }

        // DELETE matrícula (condicionado o simple)
        if (sql.startsWith('DELETE FROM matriculas')) {
            const idx = state.matriculas.findIndex((m) => m.id === params[0]);
            if (idx === -1) return { rows: [], rowCount: 0 };
            if (sql.includes('NOT EXISTS')) {
                const tieneNotas = state.calificaciones.some((c) => c.matricula_id === params[0]);
                const tieneAsist = state.asistencias.some((a) => a.matricula_id === params[0]);
                if (tieneNotas || tieneAsist) return { rows: [], rowCount: 0 };
            }
            state.matriculas.splice(idx, 1);
            return { rows: [{ id: params[0] }], rowCount: 1 };
        }

        throw new Error(`SQL no mockeado en test: ${sql}`);
    };

    const pool = {
        connect: async () => {
            let snapshot = null;
            return {
                query: async (sql, params) => {
                    const s = sql.replace(/\s+/g, ' ').trim();
                    if (s === 'BEGIN') snapshot = structuredClone(state);
                    if (s === 'ROLLBACK' && snapshot) state = snapshot;
                    return runQuery(sql, params);
                },
                release: () => {}
            };
        }
    };

    return {
        query: runQuery,
        pool
    };
}

// Inyectar mock antes de cargar server.js
const dbPath = require.resolve('../db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: crearMockDb() };
const app = require('../server');

let server;
let baseUrl;
let adminToken;
let estToken;

const crearToken = (u) => {
    const crypto = require('crypto');
    const hc = crypto.createHash('sha256').update(u.password_hash).digest('base64url').slice(0, 16);
    const rol = state.roles.find((r) => r.id === u.rol_id).nombre;
    return jwt.sign({ id: u.id, username: u.username, nombre: u.nombre_completo, email: u.email, rol, cambiarClave: false, aceptarLegal: false, hc }, process.env.JWT_SECRET, { expiresIn: '1h' });
};

async function reqJson(ruta, { method = 'GET', token = adminToken, body, headers = {} } = {}) {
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
    adminToken = crearToken(state.usuarios[0]);
    estToken = crearToken(state.usuarios[2]);
});

test.after(async () => {
    await new Promise((resolve) => server.close(resolve));
});

test('1. Retiro limpio sin notas ejecuta DELETE físico y audita eliminada', async () => {
    const ins = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: 10, asignatura_ids: [101], periodo: '2026-B' }
    });
    assert.equal(ins.status, 201);
    assert.equal(ins.data.nuevas, 1);

    const mat = state.matriculas.find((m) => m.estudiante_id === 10 && m.asignatura_id === 101 && m.periodo === '2026-B');
    assert.ok(mat);

    // Sin motivo debe rechazar con 400
    const sinMotivo = await reqJson(`/api/admin/matriculas/${mat.id}/retirar`, { method: 'POST', body: { motivo: '' } });
    assert.equal(sinMotivo.status, 400);

    const ret = await reqJson(`/api/admin/matriculas/${mat.id}/retirar`, {
        method: 'POST',
        body: { motivo: 'Error de digitación al inscribir' }
    });
    assert.equal(ret.status, 200);
    assert.equal(ret.data.accion, 'eliminada');
    assert.equal(state.matriculas.some((m) => m.id === mat.id), false);
    assert.equal(state.auditoria_matriculas.at(-1).accion, 'eliminada');
});

test('2. Retiro lógico con notas conserva notas/asistencias y oculta en portal estudiante', async () => {
    // Matrícula id=2 tiene 1 calificación y 1 asistencia
    const ret = await reqJson('/api/admin/matriculas/2/retirar', {
        method: 'POST',
        body: { motivo: 'Cambio de jornada solicitado por el estudiante' }
    });
    assert.equal(ret.status, 200);
    assert.equal(ret.data.accion, 'retirada');
    assert.equal(ret.data.notas, 1);
    assert.equal(ret.data.asistencias, 1);

    const mat = state.matriculas.find((m) => m.id === 2);
    assert.equal(mat.estado, 'retirada');
    assert.equal(mat.motivo_retiro, 'Cambio de jornada solicitado por el estudiante');
    assert.equal(state.calificaciones.filter((c) => c.matricula_id === 2).length, 1);
    assert.equal(state.asistencias.filter((a) => a.matricula_id === 2).length, 1);
    assert.equal(state.auditoria_matriculas.at(-1).accion, 'retirada');

    // Portal estudiante (/api/notas) solo ve activas
    const notasEst = await reqJson('/api/notas', { token: estToken });
    assert.equal(notasEst.status, 200);
    assert.equal(notasEst.data.asignaturas.some((a) => a.id === 103), false);
});

test('3. Reactivación de matrícula retirada conserva notas/asistencias previas, audita y respeta UNIQUE', async () => {
    await reqJson('/api/admin/matriculas/2/retirar', { method: 'POST', body: { motivo: 'Retiro temporal' } });
    const countAntes = state.matriculas.length;

    const react = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: 10, asignatura_ids: [103], periodo: '2026-B' }
    });
    assert.equal(react.status, 201);
    assert.equal(react.data.reactivadas, 1);
    assert.equal(react.data.nuevas, 0);
    assert.equal(state.matriculas.length, countAntes);
    assert.equal(state.matriculas.find((m) => m.id === 2).estado, 'activa');
    assert.equal(state.calificaciones.filter((c) => c.matricula_id === 2).length, 1);
    assert.equal(state.asistencias.filter((a) => a.matricula_id === 2).length, 1);
    const aud = state.auditoria_matriculas.at(-1);
    assert.equal(aud.accion, 'reactivada');
    assert.equal(aud.snapshot.notas_conservadas, 1);
    assert.equal(aud.snapshot.asistencias_conservadas, 1);

    // Reintentar con la misma activa -> yaInscritas=1
    const dup = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: 10, asignatura_ids: [103], periodo: '2026-B' }
    });
    assert.equal(dup.status, 201);
    assert.equal(dup.data.yaInscritas, 1);
    assert.equal(dup.data.nuevas, 0);
});

test('4. Periodos: bloquear en periodo cerrado/inexistente y proteger único periodo abierto', async () => {
    // Cerrar único periodo abierto debe fallar 409
    const cerrarUnico = await reqJson('/api/admin/periodos/2026-B', { method: 'PATCH', body: { estado: 'cerrado' } });
    assert.equal(cerrarUnico.status, 409);

    // Periodo inexistente responde 409 guiado (nunca 500)
    const inexistente = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: 10, asignatura_ids: [101], periodo: '2028-A' }
    });
    assert.equal(inexistente.status, 409);
    assert.match(inexistente.data.message, /panel de periodos/i);

    // Si periodoActual() no está sembrado, GET /api/admin/periodos devuelve aviso claro (no 500)
    state.periodos = state.periodos.filter((p) => p.codigo !== '2026-B');
    const listadoSinActual = await reqJson('/api/admin/periodos');
    assert.equal(listadoSinActual.status, 200);
    assert.equal(listadoSinActual.data.periodoActualExiste, false);
    assert.match(listadoSinActual.data.aviso, /Crea el periodo en el panel de periodos/i);

    // Restaurar 2026-B, crear 2027-A abierto y cerrar 2026-B
    state.periodos.push({ codigo: '2026-B', estado: 'abierto', creado_en: new Date().toISOString(), cerrado_en: null });
    const crear = await reqJson('/api/admin/periodos', { method: 'POST', body: { codigo: '2027-A', estado: 'abierto' } });
    assert.equal(crear.status, 201);
    const cerrar = await reqJson('/api/admin/periodos/2026-B', { method: 'PATCH', body: { estado: 'cerrado' } });
    assert.equal(cerrar.status, 200);

    // Matricular o retirar en 2026-B cerrado debe fallar 409
    const matCerrado = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: 10, asignatura_ids: [101], periodo: '2026-B' }
    });
    assert.equal(matCerrado.status, 409);

    const retCerrado = await reqJson('/api/admin/matriculas/2/retirar', {
        method: 'POST',
        body: { motivo: 'Intento en cerrado' }
    });
    assert.equal(retCerrado.status, 409);
});

test('5. Validaciones: programa ajeno, actualizar_programa default false, materia aprobada y estudiante inactivo', async () => {
    // Asignatura 201 pertenece a Enfermería (programa 2), estudiante 10 es de programa 1
    const ajena = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: 10, programa_id: 2, asignatura_ids: [201], periodo: '2026-B' }
    });
    assert.equal(ajena.status, 400);
    // actualizar_programa por defecto es false -> no cambió programa_id del estudiante 10
    assert.equal(state.usuarios.find((u) => u.id === 10).programa_id, 1);

    // Asignatura general 301 sí es permitida
    const general = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: 10, asignatura_ids: [301], periodo: '2026-B' }
    });
    assert.equal(general.status, 201);

    // Asignatura 102 ya está aprobada por estudiante 10 -> rechazada 409
    const aprobada = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: 10, asignatura_ids: [102], periodo: '2026-B' }
    });
    assert.equal(aprobada.status, 409);

    // Estudiante inactivo (12) -> rechazado 409
    const inactivo = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: 12, asignatura_ids: [101], periodo: '2026-B' }
    });
    assert.equal(inactivo.status, 409);
});

test('6. Masiva: tope, dry-run sin mutaciones, exclusión por estado e idempotencia', async () => {
    // Tope > 200 estudiantes
    const muchos = Array.from({ length: 201 }, (_, i) => i + 10);
    const sobreTope = await reqJson('/api/admin/matriculas/masiva', {
        method: 'POST',
        body: { estudiante_ids: muchos, programa_id: 1, nivel: 1, periodo: '2026-B' }
    });
    assert.equal(sobreTope.status, 400);

    // Dry-run con activos (10, 13), retirado (11) e inactivo (12)
    const matsAntes = state.matriculas.length;
    const dry = await reqJson('/api/admin/matriculas/masiva/previsualizar', {
        method: 'POST',
        body: { estudiante_ids: [10, 11, 12, 13], programa_id: 1, nivel: 1, periodo: '2026-B' }
    });
    assert.equal(dry.status, 200);
    assert.equal(dry.data.dryRun, true);
    assert.equal(dry.data.resumen.elegibles, 2);
    assert.equal(dry.data.resumen.excluidosPorEstado, 2);
    assert.equal(dry.data.resumen.aprobadasOmitidas, 1); // est 10 aprobó 102
    assert.equal(dry.data.resumen.nuevas, 3); // est10: 101; est13: 101, 102
    assert.equal(state.matriculas.length, matsAntes);

    // Ejecución masiva con Idempotency-Key (doble envío no duplica ni cambia conteo)
    const payload = { estudiante_ids: [10, 11, 12, 13], programa_id: 1, nivel: 1, periodo: '2026-B' };
    const r1 = await reqJson('/api/admin/matriculas/masiva', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'lote-demo-1' },
        body: payload
    });
    assert.equal(r1.status, 201);
    assert.equal(r1.data.resumen.nuevas, 3);

    const r2 = await reqJson('/api/admin/matriculas/masiva', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'lote-demo-1' },
        body: payload
    });
    assert.equal(r2.status, 201);
    assert.equal(r2.headers.get('idempotent-replayed'), 'true');
    assert.deepEqual(r2.data, r1.data);
});

test('7. Endpoint liviano /api/admin/estudiantes filtra y calcula aprobadas + nivel_actual', async () => {
    const todos = await reqJson('/api/admin/estudiantes');
    assert.equal(todos.status, 200);
    assert.equal(todos.data.estudiantes.length, 4);

    const ana = todos.data.estudiantes.find((e) => e.id === 10);
    assert.equal(ana.aprobadas, 1);
    assert.equal(ana.nivel_actual, 2);

    const activos = await reqJson('/api/admin/estudiantes?activos=1&q=1004');
    assert.equal(activos.status, 200);
    assert.equal(activos.data.estudiantes.length, 1);
    assert.equal(activos.data.estudiantes[0].nombre_completo, 'Carlos Activo');
    assert.equal(activos.data.estudiantes[0].aprobadas, 0);
    assert.equal(activos.data.estudiantes[0].nivel_actual, null);
});
