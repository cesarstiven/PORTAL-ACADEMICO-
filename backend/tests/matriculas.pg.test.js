const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

// DOBLE GUARDA OBLIGATORIA: evita ejecutar por accidente contra producción
function validarEntornoDePruebas() {
    if (process.env.ALLOW_TEST_DB !== '1') {
        console.error('ABORTADO: test:pg exige ALLOW_TEST_DB=1 para evitar ejecución accidental contra producción.');
        process.exit(1);
    }
    const rawUrl = process.env.DATABASE_URL || '';
    if (!rawUrl) {
        console.error('ABORTADO: Falta DATABASE_URL para ejecutar test:pg.');
        process.exit(1);
    }
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        console.error('ABORTADO: DATABASE_URL no es una URL válida.');
        process.exit(1);
    }
    const host = (parsed.hostname || '').toLowerCase();
    const dbName = (parsed.pathname || '').replace(/^\//, '').toLowerCase();
    const esLocal = host === 'localhost' || host === '127.0.0.1';
    const tieneTest = host.includes('test') || dbName.includes('test');
    if (!esLocal && !tieneTest) {
        console.error(`ABORTADO: DATABASE_URL (${host}/${dbName}) no corresponde a un entorno de pruebas (debe usar localhost o contener "test").`);
        process.exit(1);
    }
}

validarEntornoDePruebas();

const db = require('../db');
const app = require('../server');
const { periodoActual } = require('../academico');

const sqlMigracion = fs.readFileSync(path.join(__dirname, '..', 'migrations', '20261213_matriculas_hardening.sql'), 'utf8');

let server;
let baseUrl;
let adminToken;
const tempIds = { adminId: null, estId: null, progId: null, asigIds: [] };

async function reqJson(ruta, { method = 'GET', body } = {}) {
    const res = await fetch(`${baseUrl}${ruta}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const data = await res.json();
    return { status: res.status, data };
}

test.before(async () => {
    await db.query(sqlMigracion);

    const tag = `pgtest_${Date.now()}`;
    const adminRes = await db.query(
        `INSERT INTO usuarios (username, password_hash, nombre_completo, email, rol_id)
         VALUES ($1, 'hash_test', 'Admin PG Test', $2, (SELECT id FROM roles WHERE nombre = 'Administrador'))
         RETURNING id, username, nombre_completo, email, password_hash`,
        [`${tag}_adm`, `${tag}_adm@test.local`]
    );
    tempIds.adminId = adminRes.rows[0].id;
    const hc = crypto.createHash('sha256').update(adminRes.rows[0].password_hash).digest('base64url').slice(0, 16);
    adminToken = jwt.sign(
        { id: adminRes.rows[0].id, username: adminRes.rows[0].username, nombre: adminRes.rows[0].nombre_completo, email: adminRes.rows[0].email, rol: 'Administrador', cambiarClave: false, aceptarLegal: false, hc },
        process.env.JWT_SECRET,
        { expiresIn: '1h' }
    );

    const progRes = await db.query(`INSERT INTO programas (nombre, resolucion) VALUES ($1, '999999') RETURNING id`, [`Programa ${tag}`]);
    tempIds.progId = progRes.rows[0].id;

    const estRes = await db.query(
        `INSERT INTO usuarios (username, password_hash, nombre_completo, email, rol_id, programa_id)
         VALUES ($1, 'hash_test', 'Estudiante PG Test', $2, (SELECT id FROM roles WHERE nombre = 'Estudiante'), $3)
         RETURNING id`,
        [`${tag}_est`, `${tag}_est@test.local`, tempIds.progId]
    );
    tempIds.estId = estRes.rows[0].id;

    for (const suf of ['A', 'B']) {
        const aRes = await db.query(`INSERT INTO asignaturas (nombre) VALUES ($1) RETURNING id`, [`Materia ${suf} ${tag}`]);
        tempIds.asigIds.push(aRes.rows[0].id);
        await db.query(`INSERT INTO programa_asignaturas (programa_id, asignatura_id, nivel) VALUES ($1, $2, 1)`, [tempIds.progId, aRes.rows[0].id]);
    }

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
            baseUrl = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
    });
});

test.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (tempIds.estId) {
        await db.query(`DELETE FROM calificaciones WHERE matricula_id IN (SELECT id FROM matriculas WHERE estudiante_id = $1)`, [tempIds.estId]);
        await db.query(`DELETE FROM asistencias WHERE matricula_id IN (SELECT id FROM matriculas WHERE estudiante_id = $1)`, [tempIds.estId]);
        await db.query(`DELETE FROM auditoria_matriculas WHERE estudiante_id = $1`, [tempIds.estId]);
        await db.query(`DELETE FROM matriculas WHERE estudiante_id = $1`, [tempIds.estId]);
        await db.query(`DELETE FROM usuarios WHERE id = $1`, [tempIds.estId]);
    }
    if (tempIds.asigIds.length) await db.query(`DELETE FROM asignaturas WHERE id = ANY($1::int[])`, [tempIds.asigIds]);
    if (tempIds.progId) await db.query(`DELETE FROM programas WHERE id = $1`, [tempIds.progId]);
    if (tempIds.adminId) {
        await db.query(`DELETE FROM auditoria_matriculas WHERE usuario_id = $1`, [tempIds.adminId]);
        await db.query(`DELETE FROM usuarios WHERE id = $1`, [tempIds.adminId]);
    }
    await db.pool.end();
});

test('PG: ON DELETE RESTRICT bloquea borrar matrícula con notas y retiro lógico/físico + reactivación funcionan', async () => {
    const periodo = periodoActual();
    const [asigSinNotas, asigConNotas] = tempIds.asigIds;

    // 1. Matricular ambas
    const matRes = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: tempIds.estId, asignatura_ids: [asigSinNotas, asigConNotas], periodo }
    });
    assert.equal(matRes.status, 201);
    assert.equal(matRes.data.nuevas, 2);

    const filas = (await db.query(`SELECT id, asignatura_id FROM matriculas WHERE estudiante_id = $1 AND periodo = $2`, [tempIds.estId, periodo])).rows;
    const matSin = filas.find((f) => f.asignatura_id === asigSinNotas).id;
    const matCon = filas.find((f) => f.asignatura_id === asigConNotas).id;

    // 2. Retiro limpio sin notas -> DELETE físico
    const retLim = await reqJson(`/api/admin/matriculas/${matSin}/retirar`, { method: 'POST', body: { motivo: 'Error de prueba' } });
    assert.equal(retLim.status, 200);
    assert.equal(retLim.data.accion, 'eliminada');

    // 3. Insertar nota en matCon y probar que DELETE directo falla por ON DELETE RESTRICT (23503)
    await db.query(`INSERT INTO calificaciones (matricula_id, corte, nota) VALUES ($1, 1, 4.0)`, [matCon]);
    await assert.rejects(
        () => db.query(`DELETE FROM matriculas WHERE id = $1`, [matCon]),
        (err) => err.code === '23503'
    );

    // 4. Retiro lógico conserva nota y reactivación la mantiene intacta
    const retLog = await reqJson(`/api/admin/matriculas/${matCon}/retirar`, { method: 'POST', body: { motivo: 'Retiro lógico prueba' } });
    assert.equal(retLog.status, 200);
    assert.equal(retLog.data.accion, 'retirada');

    const react = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: tempIds.estId, asignatura_ids: [asigConNotas], periodo }
    });
    assert.equal(react.status, 201);
    assert.equal(react.data.reactivadas, 1);

    const notas = (await db.query(`SELECT COUNT(*)::int AS total FROM calificaciones WHERE matricula_id = $1`, [matCon])).rows[0].total;
    assert.equal(notas, 1);

    // 5. Duplicado sobre activa respeta UNIQUE
    const dup = await reqJson('/api/admin/matriculas', {
        method: 'POST',
        body: { estudiante_id: tempIds.estId, asignatura_ids: [asigConNotas], periodo }
    });
    assert.equal(dup.status, 201);
    assert.equal(dup.data.yaInscritas, 1);
    assert.equal(dup.data.nuevas, 0);
});
