const express = require('express');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const PDFDocument = require('pdfkit');
const QRCode = require('qrcode');
require('dotenv').config();
const db = require('./db');
const { NOTA_MINIMA, num, periodoActual, resumenNotas, estaAprobada, evaluarHistorialAsignaturas } = require('./academico');
const excel = require('./excel');

const PORT = process.env.PORT || 5000;
// URL pública (QR del certificado y confirmación de ePayco). Si PUBLIC_URL no es una URL válida se ignora
// sin imprimirla (podría ser una clave pegada por error) y se usa la que Render define sola.
let urlPublica = process.env.PUBLIC_URL || '';
if (urlPublica && !/^https?:\/\/[^\s/]+/.test(urlPublica)) {
    console.error('❌ PUBLIC_URL no es una URL (debe empezar con https://): se ignora. Corrígela en las variables de entorno.');
    urlPublica = '';
}
const PUBLIC_URL = (urlPublica || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
// Nombre oficial del programa: solo los técnicos laborales con resolución llevan "Técnico Laboral en"
const nombrePrograma = (nombre, tipo) => (tipo === 'CURSO' ? nombre : `Técnico Laboral en ${nombre}`);
// Matrícula por módulos: 1 módulo = 1 mes. Se puede pagar completo o de a cuotas (mínimo una cuota por pago).
const PRECIO_MODULO = 100000;
const CUOTA_MINIMA = 25000;
const LICENCIA = 'Resolución 002844';
// Datos del RUT de CEPDECO
const RAZON_SOCIAL = 'Corporación Educativa para el Desarrollo de Colombia LTDA';
const NIT = '901.564.263-9';
// Firma del certificado: null usa firma institucional genérica hasta contar con autorización formal del nombre propio.
const FIRMA_CERTIFICADO = null;
// Aviso "Versión de demostración" en el portal. Se apaga con MODO_DEMO=off (cuando sea oficial)
const MODO_DEMO = process.env.MODO_DEMO !== 'off';

let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    if (process.env.NODE_ENV === 'production') {
        console.error('❌ Falta JWT_SECRET en producción');
        process.exit(1);
    }
    JWT_SECRET = crypto.randomBytes(32).toString('hex');
    console.warn('⚠️  JWT_SECRET no definido: se generó uno temporal (las sesiones se pierden al reiniciar).');
}

const app = express();
// Cabeceras de seguridad (sin CORS: el portal y la API están en el mismo dominio, así otros sitios no pueden leer sus respuestas)
app.disable('x-powered-by');
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (process.env.NODE_ENV === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
});
// Render pone el servidor detrás de un proxy: así req.ip es la IP real del visitante
app.set('trust proxy', 1);
app.use('/api/admin/matriculas/masiva', express.json({ limit: '64kb' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Imágenes y fuentes casi nunca cambian: el navegador las guarda 7 días (si se cambia un logo, se ve al vencer o con Ctrl+F5)
// Chart.js (MIT) servido desde el propio portal, sin depender de un CDN
app.use('/vendor/chart', express.static(path.join(__dirname, 'node_modules', 'chart.js', 'dist'), { maxAge: '7d' }));
for (const carpeta of ['img', 'fonts']) app.use(`/${carpeta}`, express.static(path.join(__dirname, 'public', carpeta), { maxAge: '7d' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Utilidades ----------
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nuevaReferencia = (usuarioId) => `CEP-${Date.now()}-${usuarioId}-${crypto.randomBytes(2).toString('hex')}`;

// Ejecuta fn(cli) en una transacción segura: si ROLLBACK falla (ej. corte del pooler),
// destruye la conexión con cli.release(rbErr) sin ocultar el error original.
async function conTransaccion(fn) {
    const cli = await db.pool.connect();
    let releaseErr;
    try {
        await cli.query('BEGIN');
        const resultado = await fn(cli);
        await cli.query('COMMIT');
        return resultado;
    } catch (err) {
        try {
            await cli.query('ROLLBACK');
        } catch (rbErr) {
            releaseErr = rbErr;
            console.error('[BD] Error al ejecutar ROLLBACK (descartando conexión):', rbErr.message);
        }
        throw err;
    } finally {
        cli.release(releaseErr);
    }
}

// Huella corta de la contraseña guardada: va dentro del token. Si la clave cambia (o el admin la resetea),
// la huella deja de coincidir y todas las sesiones anteriores se cierran al instante.
const huellaClave = (hash) => crypto.createHash('sha256').update(String(hash)).digest('base64url').slice(0, 16);

// Fecha de hoy en Colombia (la base corre en UTC)
const HOY_SQL = "(NOW() AT TIME ZONE 'America/Bogota')::date";
const MSG_NO_VIGENTE = 'Tu acceso al portal de CEPDECO no está vigente. Comunícate con Secretaría Académica.';
// Vigencia de la cuenta: si la fecha ya pasó, la cuenta pasa sola a INACTIVO_RETIRADO. u = { estado_cuenta, vencida }
async function cuentaVigente(id, u) {
    if (u.estado_cuenta === 'ACTIVO' && u.vencida) {
        await db.query(`UPDATE usuarios SET estado_cuenta = 'INACTIVO_RETIRADO', motivo_estado = 'Vigencia vencida' WHERE id = $1`, [id]);
        return false;
    }
    return u.estado_cuenta === 'ACTIVO';
}

async function auth(req, res, next) {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token) return res.status(401).json({ success: false, message: 'Sesión requerida' });
    try {
        req.user = jwt.verify(token, JWT_SECRET);
    } catch {
        return res.status(401).json({ success: false, message: 'Sesión inválida o expirada' });
    }
    const actual = (await db.query(
        `SELECT password_hash, estado_cuenta, fecha_vencimiento_acceso < ${HOY_SQL} AS vencida FROM usuarios WHERE id = $1`, [req.user.id]
    )).rows[0];
    if (!actual || req.user.hc !== huellaClave(actual.password_hash)) {
        return res.status(401).json({ success: false, message: 'Tu sesión se cerró porque la contraseña cambió. Inicia sesión de nuevo.' });
    }
    if (!(await cuentaVigente(req.user.id, actual))) return res.status(403).json({ success: false, message: MSG_NO_VIGENTE, noVigente: true });
    // Sin aceptar los documentos legales solo se permite consultar la sesión y aceptarlos
    if (req.user.aceptarLegal && !['/api/auth/me', '/api/legal/aceptar'].includes(req.path)) {
        return res.status(403).json({ success: false, message: 'Debes aceptar los Términos de uso y la Política de Tratamiento de Datos para continuar' });
    }
    // Con clave temporal solo se permite consultar la sesión y cambiar la clave
    // (y aceptar los documentos legales, que van primero: un usuario nuevo tiene ambos pendientes)
    if (req.user.cambiarClave && !['/api/auth/me', '/api/auth/cambiar-clave', '/api/legal/aceptar'].includes(req.path)) {
        return res.status(403).json({ success: false, message: 'Debes cambiar tu contraseña temporal antes de continuar' });
    }
    next();
}

// Versión vigente de los documentos legales. Al cambiarla, todos deben aceptarlos de nuevo al entrar.
const VERSION_LEGAL = '0.1';
const aceptoLegal = async (usuarioId) =>
    (await db.query('SELECT 1 FROM aceptaciones_legales WHERE usuario_id = $1 AND version = $2', [usuarioId, VERSION_LEGAL])).rowCount > 0;

const firmarSesion = (u) => {
    const perfil = { id: u.id, username: u.username, nombre: u.nombre_completo, email: u.email, rol: u.rol, cambiarClave: !!u.debe_cambiar_clave, aceptarLegal: !u.acepto_legal, hc: huellaClave(u.password_hash) };
    return { token: jwt.sign(perfil, JWT_SECRET, { expiresIn: '8h' }), user: perfil };
};

const rol = (...roles) => (req, res, next) =>
    roles.includes(req.user.rol)
        ? next()
        : res.status(403).json({ success: false, message: 'No tienes permiso para esta acción' });

// Error con código HTTP (lo responde el manejador de errores del final)
const httpError = (status, message) => Object.assign(new Error(message), { status });

// ---------- Validación de datos personales (crear, editar y carga masiva) ----------
const RE_USUARIO = /^[A-Za-z0-9._-]{3,40}$/;
const RE_CORREO = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const RE_DOCUMENTO = /^[0-9A-Za-z-]{4,20}$/;
const RE_TELEFONO = /^[0-9 +()-]{7,20}$/;
const RE_PERIODO = /^\d{4}-[AB]$/;

// Devuelve { errores, datos } con los campos limpios; documento y teléfono son opcionales (vacío = null)
function validarPersona(d) {
    const errores = [];
    const datos = {
        nombre_completo: String(d.nombre_completo ?? '').trim().replace(/\s+/g, ' '),
        email: String(d.email ?? '').trim().toLowerCase(),
        tipo_documento: String(d.tipo_documento ?? '').trim().toUpperCase() || null,
        documento: String(d.documento ?? '').replace(/[.\s]/g, '').trim() || null,
        telefono: String(d.telefono ?? '').trim() || null
    };
    if (datos.nombre_completo.length < 3 || datos.nombre_completo.length > 100) errores.push('El nombre completo debe tener entre 3 y 100 caracteres');
    if (!RE_CORREO.test(datos.email) || datos.email.length > 100) errores.push('El correo no es válido (máximo 100 caracteres)');
    if (datos.documento && !RE_DOCUMENTO.test(datos.documento)) errores.push('El documento solo admite números, letras y guion (4 a 20)');
    if (datos.documento && !excel.TIPOS_DOCUMENTO.includes(datos.tipo_documento)) errores.push(`Elige el tipo de documento (${excel.TIPOS_DOCUMENTO.join(', ')})`);
    if (!datos.documento) datos.tipo_documento = null;
    if (datos.telefono && !RE_TELEFONO.test(datos.telefono)) errores.push('El teléfono solo admite números, espacios, +, guion y paréntesis (7 a 20)');
    return { errores, datos };
}

// Clave temporal aleatoria, sin caracteres que se confunden (0/O, 1/l/I)
const ALFABETO_CLAVE = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const claveTemporal = () => Array.from({ length: 10 }, () => ALFABETO_CLAVE[crypto.randomInt(ALFABETO_CLAVE.length)]).join('');

// Recibe un .xlsx como cuerpo binario (máx. 2 MB)
const subirExcel = express.raw({ type: () => true, limit: '2mb' });

function safeEqual(a, b) {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
}

// Municipio de origen y jornada (solo estudiantes; para el análisis de Gerencia). Vacío = sin registrar.
const MUNICIPIOS = ['Valledupar', 'Agustín Codazzi', 'La Paz', 'San Diego', 'Manaure', 'Becerril'];
const JORNADAS = ['Mañana', 'Tarde', 'Sabatino', 'Nocturno', 'Dominical'];
function validarOrigen(b, errores) {
    const municipio = String(b.municipio ?? '').trim() || null;
    const jornada = String(b.jornada ?? '').trim() || null;
    if (municipio && !MUNICIPIOS.includes(municipio)) errores.push('Municipio de origen inválido');
    if (jornada && !JORNADAS.includes(jornada)) errores.push('Jornada inválida');
    return { municipio, jornada };
}
// Fecha AAAA-MM-DD que existe de verdad (rechaza 2026-02-31)
const fechaValida = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;

// ---------- Salud ----------
app.get('/api/health', async (req, res) => {
    try {
        const result = await db.query('SELECT NOW()');
        res.json({
            status: 'OK',
            message: 'Servidor Backend y Base de Datos Supabase conectados correctamente',
            time: result.rows[0].now
        });
    } catch (error) {
        console.error('❌ /api/health: no se pudo conectar a la BD:', error.message);
        res.status(500).json({ status: 'ERROR', message: 'Error conectando a la BD' });
    }
});

// ---------- Autenticación ----------
// Límite de intentos fallidos cada 15 minutos: 10 por usuario y 40 por conexión (IP).
// El de la IP es más alto porque en la sede muchos estudiantes comparten la misma conexión a internet.
const VENTANA_LOGIN = 15 * 60 * 1000;
const MAX_FALLOS = { u: 10, ip: 40 };
const fallosLogin = new Map(); // clave -> { n, desde }
const bloqueado = (k) => { const f = fallosLogin.get(k); return f && Date.now() - f.desde < VENTANA_LOGIN && f.n >= MAX_FALLOS[k.split(':')[0]]; };
function registrarFallo(k) {
    const f = fallosLogin.get(k);
    if (!f || Date.now() - f.desde >= VENTANA_LOGIN) fallosLogin.set(k, { n: 1, desde: Date.now() });
    else f.n++;
}
setInterval(() => { for (const [k, f] of fallosLogin) if (Date.now() - f.desde >= VENTANA_LOGIN) fallosLogin.delete(k); }, VENTANA_LOGIN).unref();
// Hash de relleno: si el usuario no existe se compara igual, para no revelar qué usuarios existen por el tiempo de respuesta
const HASH_RELLENO = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) {
        return res.status(400).json({ success: false, message: 'Usuario y contraseña son obligatorios' });
    }
    const claveIp = 'ip:' + req.ip;
    const claveUsuario = 'u:' + String(username).trim().toLowerCase();
    if (bloqueado(claveIp) || bloqueado(claveUsuario)) {
        return res.status(429).json({ success: false, message: 'Demasiados intentos fallidos. Espera 15 minutos e inténtalo de nuevo.' });
    }

    const result = await db.query(
        `SELECT u.id, u.username, u.nombre_completo, u.email, u.password_hash, u.debe_cambiar_clave, r.nombre AS rol,
                u.estado_cuenta, u.fecha_vencimiento_acceso < ${HOY_SQL} AS vencida
         FROM usuarios u JOIN roles r ON u.rol_id = r.id
         WHERE LOWER(u.username) = LOWER($1)`,
        [String(username).trim()]
    );
    const user = result.rows[0];
    const fallo = () => {
        registrarFallo(claveIp);
        registrarFallo(claveUsuario);
        return res.status(401).json({ success: false, message: 'Usuario o contraseña incorrectos' });
    };
    if (!user) { await bcrypt.compare(String(password), HASH_RELLENO); return fallo(); }

    let ok;
    if (user.password_hash.startsWith('$2')) {
        ok = await bcrypt.compare(String(password), user.password_hash);
    } else {
        // Usuario heredado con clave en texto plano: valida y la migra a bcrypt
        ok = safeEqual(user.password_hash, password);
        if (ok) {
            const nuevo = await bcrypt.hash(String(password), 10);
            await db.query('UPDATE usuarios SET password_hash = $1 WHERE id = $2', [nuevo, user.id]);
            user.password_hash = nuevo;
        }
    }
    if (!ok) return fallo();

    fallosLogin.delete(claveUsuario);
    if (!(await cuentaVigente(user.id, user))) return res.status(403).json({ success: false, message: MSG_NO_VIGENTE });
    res.json({ success: true, ...firmarSesion({ ...user, acepto_legal: await aceptoLegal(user.id) }) });
});

app.get('/api/auth/me', auth, (req, res) => res.json({ success: true, user: req.user }));

// Configuración pública del portal (el frontend muestra el aviso de demostración si demo = true)
app.get('/api/config', (req, res) => res.json({ demo: MODO_DEMO }));

// Información pública: cursos que ofrece CEPDECO (para el inicio y el login)
app.get('/api/programas', async (req, res) => {
    const r = await db.query(
        `SELECT p.id, p.nombre, p.resolucion, p.tipo, p.duracion_meses, p.unidad, p.modalidad, p.horario,
                COALESCE((SELECT json_agg(json_build_object('nivel', pa.nivel, 'nombre', a.nombre) ORDER BY pa.nivel, a.nombre)
                          FROM programa_asignaturas pa JOIN asignaturas a ON a.id = pa.asignatura_id WHERE pa.programa_id = p.id), '[]') AS malla
         FROM programas p ORDER BY p.tipo DESC, p.nombre`
    );
    res.json({ success: true, programas: r.rows });
});

// Datos del usuario en sesión (Mis datos personales / Mi programa)
app.get('/api/perfil', auth, async (req, res) => {
    const r = await db.query(
        `SELECT u.username, u.nombre_completo, u.email, u.created_at, u.tipo_documento, u.documento, u.telefono, r.nombre AS rol,
                p.id AS programa_id, p.nombre AS programa, p.resolucion AS programa_resolucion, p.tipo, p.duracion_meses, p.unidad, p.modalidad, p.horario
         FROM usuarios u JOIN roles r ON r.id = u.rol_id
         LEFT JOIN programas p ON p.id = u.programa_id
         WHERE u.id = $1`,
        [req.user.id]
    );
    const u = r.rows[0];
    if (!u) return res.status(404).json({ success: false, message: 'Usuario no encontrado' });
    const malla = u.programa_id
        ? (await db.query(
            `SELECT pa.nivel, a.nombre FROM programa_asignaturas pa JOIN asignaturas a ON a.id = pa.asignatura_id
             WHERE pa.programa_id = $1 ORDER BY pa.nivel, a.nombre`, [u.programa_id])).rows
        : [];
    res.json({
        success: true,
        perfil: {
            username: u.username,
            nombre: u.nombre_completo,
            email: u.email,
            tipo_documento: u.tipo_documento,
            documento: u.documento,
            telefono: u.telefono,
            rol: u.rol,
            creado: u.created_at,
            programa: u.programa_id ? { nombre: u.programa, nombreOficial: nombrePrograma(u.programa, u.tipo), resolucion: u.programa_resolucion,
                tipo: u.tipo, duracion_meses: u.duracion_meses, unidad: u.unidad, modalidad: u.modalidad, horario: u.horario, malla } : null
        },
        periodoActual: periodoActual()
    });
});

// Cambio de contraseña (obligatorio si la cuenta tiene clave temporal)
app.post('/api/auth/cambiar-clave', auth, async (req, res) => {
    const { actual, nueva } = req.body || {};
    if (!actual || !nueva) return res.status(400).json({ success: false, message: 'Escribe tu contraseña actual y la nueva' });
    if (String(nueva).length < 8) return res.status(400).json({ success: false, message: 'La nueva contraseña debe tener al menos 8 caracteres' });
    if (String(nueva) === String(actual)) return res.status(400).json({ success: false, message: 'La nueva contraseña debe ser distinta de la actual' });
    const r = await db.query(
        `SELECT u.id, u.username, u.nombre_completo, u.email, u.password_hash, r.nombre AS rol
         FROM usuarios u JOIN roles r ON u.rol_id = r.id WHERE u.id = $1`,
        [req.user.id]
    );
    const u = r.rows[0];
    if (!u || !u.password_hash.startsWith('$2') || !(await bcrypt.compare(String(actual), u.password_hash))) {
        return res.status(400).json({ success: false, message: 'La contraseña actual no es correcta' });
    }
    const hash = await bcrypt.hash(String(nueva), 10);
    await db.query('UPDATE usuarios SET password_hash = $1, debe_cambiar_clave = FALSE WHERE id = $2', [hash, u.id]);
    res.json({ success: true, message: 'Contraseña actualizada', ...firmarSesion({ ...u, password_hash: hash, debe_cambiar_clave: false, acepto_legal: await aceptoLegal(u.id) }) });
});

// Aceptación de los Términos de uso y la Política de Tratamiento de Datos (queda registrada con fecha, IP y navegador)
app.post('/api/legal/aceptar', auth, async (req, res) => {
    if (req.body?.acepta !== true) return res.status(400).json({ success: false, message: 'Debes marcar la casilla de aceptación' });
    await db.query(
        `INSERT INTO aceptaciones_legales (usuario_id, version, ip, user_agent) VALUES ($1, $2, $3, $4)
         ON CONFLICT (usuario_id, version) DO NOTHING`,
        [req.user.id, VERSION_LEGAL, String(req.ip || '').slice(0, 64), String(req.get('user-agent') || '').slice(0, 300)]
    );
    const r = await db.query(
        `SELECT u.id, u.username, u.nombre_completo, u.email, u.password_hash, u.debe_cambiar_clave, r.nombre AS rol
         FROM usuarios u JOIN roles r ON u.rol_id = r.id WHERE u.id = $1`,
        [req.user.id]
    );
    res.json({ success: true, message: 'Gracias. Tu aceptación quedó registrada', ...firmarSesion({ ...r.rows[0], acepto_legal: true }) });
});

// ---------- Estudiante: notas ----------
app.get('/api/notas', auth, rol('Estudiante'), async (req, res) => {
    const r = await db.query(
        `SELECT a.id, a.nombre, m.periodo,
                MAX(CASE WHEN c.corte = 1 THEN c.nota END) AS c1,
                MAX(CASE WHEN c.corte = 2 THEN c.nota END) AS c2,
                MAX(CASE WHEN c.corte = 3 THEN c.nota END) AS c3
         FROM matriculas m
         JOIN asignaturas a ON a.id = m.asignatura_id
         LEFT JOIN calificaciones c ON c.matricula_id = m.id
         WHERE m.estudiante_id = $1 AND m.estado = 'activa'
         GROUP BY a.id, a.nombre, m.periodo
         ORDER BY m.periodo DESC, a.nombre`,
        [req.user.id]
    );
    res.json({
        success: true,
        notaMinima: NOTA_MINIMA,
        periodoActual: periodoActual(),
        asignaturas: r.rows.map((row) => ({ id: row.id, nombre: row.nombre, periodo: row.periodo, ...resumenNotas(row.c1, row.c2, row.c3) }))
    });
});

// ---------- Docente / Admin: gestión de notas ----------
// Garantiza que la tabla asistencias exista aunque schema.sql no se haya vuelto a ejecutar manualmente
let asistenciasListas = null;
const asegurarAsistencias = () => (asistenciasListas ||= db.query(
    `CREATE TABLE IF NOT EXISTS asistencias (
        id SERIAL PRIMARY KEY,
        matricula_id INT NOT NULL REFERENCES matriculas(id) ON DELETE RESTRICT,
        semana SMALLINT NOT NULL CHECK (semana BETWEEN 1 AND 4),
        estado VARCHAR(10) NOT NULL CHECK (estado IN ('ASISTIO', 'FALTA', 'EXCUSA')),
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (matricula_id, semana)
    );
    CREATE INDEX IF NOT EXISTS asistencias_matricula_idx ON asistencias (matricula_id);
    ALTER TABLE public.asistencias ENABLE ROW LEVEL SECURITY;`
).catch((e) => { asistenciasListas = null; throw e; }));

app.get('/api/docente/asignaturas', auth, rol('Docente', 'Administrador'), async (req, res) => {
    await asegurarAsistencias();
    const esAdmin = req.user.rol === 'Administrador';
    const asig = await db.query(
        `SELECT id, nombre FROM asignaturas ${esAdmin ? '' : 'WHERE docente_id = $1'} ORDER BY nombre`,
        esAdmin ? [] : [req.user.id]
    );
    const ids = asig.rows.map((a) => a.id);
    let alumnos = [];
    if (ids.length) {
        const r = await db.query(
            `SELECT m.id AS matricula_id, m.asignatura_id, u.nombre_completo, u.username, u.documento,
                    MAX(CASE WHEN c.corte = 1 THEN c.nota END) AS c1,
                    MAX(CASE WHEN c.corte = 2 THEN c.nota END) AS c2,
                    MAX(CASE WHEN c.corte = 3 THEN c.nota END) AS c3,
                    MAX(CASE WHEN asis.semana = 1 THEN asis.estado END) AS s1,
                    MAX(CASE WHEN asis.semana = 2 THEN asis.estado END) AS s2,
                    MAX(CASE WHEN asis.semana = 3 THEN asis.estado END) AS s3,
                    MAX(CASE WHEN asis.semana = 4 THEN asis.estado END) AS s4
             FROM matriculas m
             JOIN usuarios u ON u.id = m.estudiante_id
             LEFT JOIN calificaciones c ON c.matricula_id = m.id
             LEFT JOIN asistencias asis ON asis.matricula_id = m.id
             WHERE m.asignatura_id = ANY($1) AND m.estado = 'activa'
             GROUP BY m.id, m.asignatura_id, u.nombre_completo, u.username, u.documento
             ORDER BY u.nombre_completo`,
            [ids]
        );
        alumnos = r.rows;
    }
    res.json({
        success: true,
        notaMinima: NOTA_MINIMA,
        asignaturas: asig.rows.map((a) => ({
            ...a,
            estudiantes: alumnos
                .filter((s) => s.asignatura_id === a.id)
                .map((s) => ({
                    matricula_id: s.matricula_id,
                    nombre: s.nombre_completo,
                    username: s.username,
                    documento: s.documento,
                    asistencias: [s.s1 || null, s.s2 || null, s.s3 || null, s.s4 || null],
                    ...resumenNotas(s.c1, s.c2, s.c3)
                }))
        }))
    });
});

app.post('/api/docente/notas', auth, rol('Docente', 'Administrador'), async (req, res) => {
    const matriculaId = parseInt(req.body.matricula_id, 10);
    const corte = parseInt(req.body.corte, 10);
    const nota = Number(req.body.nota);
    if (!Number.isInteger(matriculaId) || ![1, 2, 3].includes(corte) || !Number.isFinite(nota) || nota < 0 || nota > 5) {
        return res.status(400).json({ success: false, message: 'Datos inválidos: corte 1-3 y nota entre 0.0 y 5.0' });
    }
    const m = await db.query(
        `SELECT a.docente_id FROM matriculas m JOIN asignaturas a ON a.id = m.asignatura_id WHERE m.id = $1 AND m.estado = 'activa'`,
        [matriculaId]
    );
    if (!m.rows.length) return res.status(404).json({ success: false, message: 'Matrícula no encontrada' });
    if (req.user.rol === 'Docente' && m.rows[0].docente_id !== req.user.id) {
        return res.status(403).json({ success: false, message: 'Esta asignatura no está a tu cargo' });
    }
    await db.query(
        `INSERT INTO calificaciones (matricula_id, corte, nota) VALUES ($1, $2, $3)
         ON CONFLICT (matricula_id, corte) DO UPDATE SET nota = EXCLUDED.nota, updated_at = CURRENT_TIMESTAMP`,
        [matriculaId, corte, Math.round(nota * 100) / 100]
    );
    res.json({ success: true, message: 'Calificación guardada' });
});

// Asignatura a cargo de quien consulta (el administrador puede ver todas)
async function asignaturaPermitida(req, id) {
    const r = await db.query(
        `SELECT a.id, a.nombre, a.docente_id, u.nombre_completo AS docente_nombre
         FROM asignaturas a LEFT JOIN usuarios u ON u.id = a.docente_id WHERE a.id = $1`,
        [parseInt(id, 10) || 0]
    );
    const a = r.rows[0];
    if (!a) throw httpError(404, 'Asignatura no encontrada');
    if (req.user.rol === 'Docente' && a.docente_id !== req.user.id) throw httpError(403, 'Esta asignatura no está a tu cargo');
    return a;
}

async function estudiantesDeAsignatura(asignaturaId) {
    await asegurarAsistencias();
    const r = await db.query(
        `SELECT m.id AS matricula_id, u.nombre_completo AS nombre, u.username, u.documento, u.jornada,
                MAX(CASE WHEN c.corte = 1 THEN c.nota END) AS c1,
                MAX(CASE WHEN c.corte = 2 THEN c.nota END) AS c2,
                MAX(CASE WHEN c.corte = 3 THEN c.nota END) AS c3,
                MAX(CASE WHEN asis.semana = 1 THEN asis.estado END) AS s1,
                MAX(CASE WHEN asis.semana = 2 THEN asis.estado END) AS s2,
                MAX(CASE WHEN asis.semana = 3 THEN asis.estado END) AS s3,
                MAX(CASE WHEN asis.semana = 4 THEN asis.estado END) AS s4
         FROM matriculas m JOIN usuarios u ON u.id = m.estudiante_id
         LEFT JOIN calificaciones c ON c.matricula_id = m.id
         LEFT JOIN asistencias asis ON asis.matricula_id = m.id
         WHERE m.asignatura_id = $1 AND m.estado = 'activa'
         GROUP BY m.id, u.nombre_completo, u.username, u.documento, u.jornada ORDER BY u.nombre_completo`,
        [asignaturaId]
    );
    return r.rows.map((s) => ({
        ...s,
        asistencias: [s.s1 || null, s.s2 || null, s.s3 || null, s.s4 || null],
        ...resumenNotas(s.c1, s.c2, s.c3)
    }));
}

const matriculasDe = async (asignaturaId) =>
    new Set((await db.query(`SELECT id FROM matriculas WHERE asignatura_id = $1 AND estado = 'activa'`, [asignaturaId])).rows.map((r) => r.id));

// Guardar varias notas y/o asistencias de una asignatura en una sola operación (tabla editable o Excel GA-F006)
const ESTADOS_ASISTENCIA = ['ASISTIO', 'FALTA', 'EXCUSA'];
app.post('/api/docente/notas/lote', auth, rol('Docente', 'Administrador'), async (req, res) => {
    await asegurarAsistencias();
    const a = await asignaturaPermitida(req, req.body?.asignatura_id);
    const listaNotas = Array.isArray(req.body?.notas) ? req.body.notas : [];
    const listaAsist = Array.isArray(req.body?.asistencias) ? req.body.asistencias : [];
    if (!listaNotas.length && !listaAsist.length) return res.status(400).json({ success: false, message: 'No hay notas ni asistencias para guardar' });
    if (listaNotas.length > 3000 || listaAsist.length > 4000) return res.status(400).json({ success: false, message: 'Demasiados registros en una sola carga' });

    const notas = listaNotas.map((n) => ({ m: parseInt(n.matricula_id, 10), c: parseInt(n.corte, 10), v: Number(n.nota) }));
    if (notas.some((n) => !Number.isInteger(n.m) || ![1, 2, 3].includes(n.c) || !Number.isFinite(n.v) || n.v < 0 || n.v > 5)) {
        return res.status(400).json({ success: false, message: 'Hay notas inválidas: deben estar entre 0.0 y 5.0' });
    }
    const asist = listaAsist.map((x) => ({
        m: parseInt(x.matricula_id, 10),
        s: parseInt(x.semana, 10),
        e: x.estado === null || x.estado === '' ? null : String(x.estado).toUpperCase()
    }));
    if (asist.some((x) => !Number.isInteger(x.m) || ![1, 2, 3, 4].includes(x.s) || (x.e !== null && !ESTADOS_ASISTENCIA.includes(x.e)))) {
        return res.status(400).json({ success: false, message: 'Hay asistencias inválidas (usa Asistió, Falta o Excusa en Sem 1-4)' });
    }

    const validos = await matriculasDe(a.id);
    if (notas.some((n) => !validos.has(n.m)) || asist.some((x) => !validos.has(x.m))) {
        return res.status(400).json({ success: false, message: 'Algún registro pertenece a un estudiante que no está matriculado en esta asignatura' });
    }

    // Si una matrícula y corte/semana vienen repetidos, gana el último
    const notasUnicas = [...new Map(notas.map((n) => [`${n.m}-${n.c}`, n])).values()];
    const asistUnicas = [...new Map(asist.map((x) => [`${x.m}-${x.s}`, x])).values()];
    await conTransaccion(async (cli) => {
        if (notasUnicas.length) {
            await cli.query(
                `INSERT INTO calificaciones (matricula_id, corte, nota)
                 SELECT * FROM unnest($1::int[], $2::int[], $3::numeric[])
                 ON CONFLICT (matricula_id, corte) DO UPDATE SET nota = EXCLUDED.nota, updated_at = CURRENT_TIMESTAMP`,
                [notasUnicas.map((n) => n.m), notasUnicas.map((n) => n.c), notasUnicas.map((n) => Math.round(n.v * 100) / 100)]
            );
        }
        const borrarAsist = asistUnicas.filter((x) => x.e === null);
        if (borrarAsist.length) {
            await cli.query(
                `DELETE FROM asistencias a USING unnest($1::int[], $2::int[]) AS d(m, s)
                 WHERE a.matricula_id = d.m AND a.semana = d.s`,
                [borrarAsist.map((x) => x.m), borrarAsist.map((x) => x.s)]
            );
        }
        const guardarAsist = asistUnicas.filter((x) => x.e !== null);
        if (guardarAsist.length) {
            await cli.query(
                `INSERT INTO asistencias (matricula_id, semana, estado)
                 SELECT * FROM unnest($1::int[], $2::int[], $3::varchar[])
                 ON CONFLICT (matricula_id, semana) DO UPDATE SET estado = EXCLUDED.estado, updated_at = CURRENT_TIMESTAMP`,
                [guardarAsist.map((x) => x.m), guardarAsist.map((x) => x.s), guardarAsist.map((x) => x.e)]
            );
        }
    });

    const partes = [];
    if (notasUnicas.length) partes.push(`${notasUnicas.length} nota(s)`);
    if (asistUnicas.length) partes.push(`${asistUnicas.length} asistencia(s)`);
    res.json({ success: true, message: `${partes.join(' y ')} guardada(s) en ${a.nombre}` });
});

// Planilla Excel GA-F006 de la asignatura con sus estudiantes (para llenar fuera del portal)
const SEMESTRE_TXT = { 1: 'PRIMER SEMESTRE', 2: 'SEGUNDO SEMESTRE', 3: 'TERCER SEMESTRE' };
app.get('/api/docente/plantilla/:id', auth, rol('Docente', 'Administrador'), async (req, res) => {
    const a = await asignaturaPermitida(req, req.params.id);
    const [est, progRes] = await Promise.all([
        estudiantesDeAsignatura(a.id),
        db.query(
            `SELECT p.nombre, p.tipo, p.unidad, pa.nivel
             FROM programa_asignaturas pa JOIN programas p ON p.id = pa.programa_id
             WHERE pa.asignatura_id = $1 ORDER BY p.nombre`,
            [a.id]
        )
    ]);
    const cursos = progRes.rows.map((p) => nombrePrograma(p.nombre, p.tipo));
    const niveles = [...new Set(progRes.rows.map((p) => (p.unidad === 'mes' ? `Mes ${p.nivel}` : (SEMESTRE_TXT[p.nivel] || `Semestre ${p.nivel}`))))];
    const jornadas = [...new Set(est.map((s) => s.jornada).filter(Boolean))];
    const meta = {
        id: a.id,
        nombre: a.nombre,
        docente: a.docente_nombre || '',
        curso: cursos.length ? cursos.join(' / ') : 'General',
        semestre: niveles.join(' / '),
        jornada: jornadas.join(' / '),
        periodo: periodoActual().replace('-', '/')
    };
    const nombre = `planilla-ga-f006-${a.nombre.normalize('NFD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase()}.xlsx`;
    await excel.enviar(res, await excel.plantillaNotas(meta, est), nombre);
});

// Lee una planilla llena (GA-F006 .xlsx, .xls o .csv, o Notas) y devuelve notas y asistencias para revisarlas en la tabla (no guarda nada)
app.post('/api/docente/plantilla/:id', auth, rol('Docente', 'Administrador'), subirExcel, async (req, res) => {
    const a = await asignaturaPermitida(req, req.params.id);
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ success: false, message: 'Selecciona un archivo de Excel (.xlsx / .xls) o CSV' });
    const wb = await excel.leer(req.body, true);
    const est = await estudiantesDeAsignatura(a.id);
    const { notas, asistencias, errores, formato, escala } = excel.leerNotas(wb, a.id, est);
    res.json({ success: true, notas, asistencias, errores, formato, escala });
});

// ---------- Administrador ----------
app.get('/api/admin/resumen', auth, rol('Administrador'), async (req, res) => {
    const usuarios = await db.query(
        `SELECT u.id, u.username, u.nombre_completo, u.email, u.tipo_documento, u.documento, u.telefono,
                r.nombre AS rol, u.programa_id, p.nombre AS programa, u.municipio, u.jornada,
                u.estado_academico, u.estado_cuenta
         FROM usuarios u JOIN roles r ON r.id = u.rol_id
         LEFT JOIN programas p ON p.id = u.programa_id ORDER BY u.id`
    );
    const asignaturas = await db.query(
        `SELECT a.id, a.nombre, a.docente_id, u.nombre_completo AS docente, u.estado_cuenta AS docente_estado,
                COALESCE((SELECT json_agg(json_build_object('id', pa.programa_id, 'nivel', pa.nivel)) FROM programa_asignaturas pa
                          WHERE pa.asignatura_id = a.id), '[]') AS programas,
                (SELECT COUNT(*) FROM matriculas m WHERE m.asignatura_id = a.id AND m.estado = 'activa')::int AS estudiantes
         FROM asignaturas a LEFT JOIN usuarios u ON u.id = a.docente_id ORDER BY a.nombre`
    );
    const programas = await db.query(
        `SELECT p.id, p.nombre, p.resolucion, p.tipo, p.duracion_meses, p.unidad,
                (SELECT COUNT(*) FROM usuarios u WHERE u.programa_id = p.id)::int AS estudiantes,
                (SELECT COUNT(*) FROM programa_asignaturas pa WHERE pa.programa_id = p.id)::int AS asignaturas
         FROM programas p ORDER BY p.tipo DESC, p.nombre`
    );
    res.json({
        success: true,
        usuarios: usuarios.rows,
        asignaturas: asignaturas.rows,
        programas: programas.rows,
        periodoActual: periodoActual()
    });
});

app.post('/api/admin/usuarios', auth, rol('Administrador'), async (req, res) => {
    const b = req.body || {};
    // Siempre en minúsculas: el login no distingue mayúsculas, así "Ana" y "ana" no pueden ser dos cuentas
    const username = String(b.username ?? '').trim().toLowerCase();
    const password = String(b.password ?? '');
    if (!username || !password || !b.rol) return res.status(400).json({ success: false, message: 'Usuario, clave temporal y rol son obligatorios' });
    if (!RE_USUARIO.test(username)) return res.status(400).json({ success: false, message: 'El usuario solo admite letras, números, punto, guion y guion bajo (3 a 40)' });
    if (password.length < 8) return res.status(400).json({ success: false, message: 'La contraseña debe tener al menos 8 caracteres' });
    const { errores, datos } = validarPersona(b);
    const origen = validarOrigen(b, errores);
    if (errores.length) return res.status(400).json({ success: false, message: errores.join('. ') });
    const r = await db.query('SELECT id FROM roles WHERE nombre = $1', [b.rol]);
    if (!r.rows.length) return res.status(400).json({ success: false, message: 'Rol inválido' });
    if ((await db.query('SELECT 1 FROM usuarios WHERE LOWER(username) = $1', [username])).rowCount) {
        return res.status(409).json({ success: false, message: 'Ese usuario ya existe (no se distinguen mayúsculas)' });
    }
    try {
        const hash = await bcrypt.hash(password, 10);
        await db.query(
            // La clave que pone el admin es temporal: el usuario la cambia al entrar
            `INSERT INTO usuarios (username, password_hash, nombre_completo, email, tipo_documento, documento, telefono, rol_id, programa_id,
                                   municipio, jornada, debe_cambiar_clave)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, TRUE)`,
            [username, hash, datos.nombre_completo, datos.email, datos.tipo_documento, datos.documento, datos.telefono, r.rows[0].id,
             b.rol === 'Estudiante' && b.programa_id ? b.programa_id : null,
             b.rol === 'Estudiante' ? origen.municipio : null, b.rol === 'Estudiante' ? origen.jornada : null]
        );
        res.status(201).json({ success: true, message: 'Usuario creado: deberá cambiar la clave en su primer ingreso' });
    } catch (e) {
        if (e.code === '23505') return res.status(409).json({ success: false, message: 'El usuario, el correo o el documento ya existen' });
        if (e.code === '23503' || e.code === '22P02') return res.status(400).json({ success: false, message: 'Programa inválido' });
        throw e;
    }
});

// Editar los datos de un usuario (y, si se pide, asignarle una nueva clave temporal)
app.put('/api/admin/usuarios/:id', auth, rol('Administrador'), async (req, res) => {
    const id = parseInt(req.params.id, 10) || 0;
    const b = req.body || {};
    const actual = (await db.query(
        'SELECT u.id, u.programa_id, r.nombre AS rol FROM usuarios u JOIN roles r ON r.id = u.rol_id WHERE u.id = $1', [id])).rows[0];
    if (!actual) return res.status(404).json({ success: false, message: 'Usuario no encontrado' });
    if (actual.rol === 'Administrador' && actual.id !== req.user.id) {
        return res.status(403).json({ success: false, message: 'No puedes editar ni cambiar la clave de otro Administrador' });
    }
    const { errores, datos } = validarPersona(b);
    const origen = validarOrigen(b, errores);
    const nuevaClave = String(b.nueva_clave ?? '');
    if (nuevaClave && nuevaClave.length < 8) errores.push('La nueva clave temporal debe tener al menos 8 caracteres');
    if (errores.length) return res.status(400).json({ success: false, message: errores.join('. ') });
    const programa = actual.rol === 'Estudiante' && b.programa_id ? parseInt(b.programa_id, 10) || null : null;
    try {
        const hashNueva = nuevaClave ? await bcrypt.hash(nuevaClave, 10) : null;
        await conTransaccion(async (cli) => {
            await cli.query(
                `UPDATE usuarios
                 SET nombre_completo = $2, email = $3, tipo_documento = $4, documento = $5, telefono = $6, programa_id = $7,
                     municipio = $8, jornada = $9,
                     password_hash = COALESCE($10, password_hash),
                     debe_cambiar_clave = CASE WHEN $10 IS NOT NULL THEN TRUE ELSE debe_cambiar_clave END
                 WHERE id = $1`,
                [id, datos.nombre_completo, datos.email, datos.tipo_documento, datos.documento, datos.telefono, programa,
                 actual.rol === 'Estudiante' ? origen.municipio : null, actual.rol === 'Estudiante' ? origen.jornada : null, hashNueva]
            );
            if (actual.rol === 'Estudiante' && (actual.programa_id ?? null) !== (programa ?? null)) {
                await registrarAuditoria(cli, {
                    usuarioId: req.user.id,
                    accion: 'cambio_programa',
                    estudianteId: id,
                    snapshot: { programa_anterior: actual.programa_id ?? null, programa_nuevo: programa ?? null, origen: 'editar_usuario' }
                });
            }
        });
        res.json({ success: true, message: nuevaClave ? 'Datos actualizados. Deberá cambiar la clave temporal al entrar' : 'Datos actualizados' });
    } catch (e) {
        if (e.code === '23505') return res.status(409).json({ success: false, message: 'Ese correo o documento ya pertenece a otro usuario' });
        if (e.code === '23503') return res.status(400).json({ success: false, message: 'Programa inválido' });
        throw e;
    }
});

// Plantilla Excel para crear muchos usuarios a la vez
app.get('/api/admin/plantilla/usuarios', auth, rol('Administrador'), async (req, res) => {
    const roles = (await db.query('SELECT nombre FROM roles ORDER BY id')).rows.map((r) => r.nombre);
    const programas = (await db.query('SELECT nombre FROM programas ORDER BY nombre')).rows.map((p) => p.nombre);
    await excel.enviar(res, excel.plantillaUsuarios(roles, programas), 'plantilla-usuarios-cepdeco.xlsx');
});

// Exportar los usuarios actuales en el mismo formato de la plantilla (para corregir datos y volver a subir)
app.get('/api/admin/usuarios/exportar', auth, rol('Administrador'), async (req, res) => {
    const roles = (await db.query('SELECT nombre FROM roles ORDER BY id')).rows.map((r) => r.nombre);
    const programas = (await db.query('SELECT nombre FROM programas ORDER BY nombre')).rows.map((p) => p.nombre);
    const usuarios = (await db.query(
        `SELECT u.username, u.nombre_completo, u.email, u.tipo_documento, u.documento, u.telefono, r.nombre AS rol, p.nombre AS programa
         FROM usuarios u JOIN roles r ON r.id = u.rol_id LEFT JOIN programas p ON p.id = u.programa_id
         ORDER BY r.id, u.nombre_completo`
    )).rows;
    const hoy = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
    await excel.enviar(res, excel.plantillaUsuarios(roles, programas, usuarios), `usuarios-cepdeco-${hoy}.xlsx`);
});

// Carga masiva: crea los usuarios nuevos y actualiza los que ya existen (por nombre de usuario).
// Sin ?confirmar=1 solo muestra la vista previa; con confirmar aplica todo o nada.
app.post('/api/admin/usuarios/lote', auth, rol('Administrador'), subirExcel, async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ success: false, message: 'Selecciona un archivo de Excel' });
    const { filas, error } = excel.leerUsuarios(await excel.leer(req.body));
    if (error) return res.status(400).json({ success: false, message: error });
    if (!filas.length) return res.status(400).json({ success: false, message: 'La hoja "Usuarios" está vacía' });

    const sinTilde = (t) => String(t ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
    const roles = new Map((await db.query('SELECT id, nombre FROM roles')).rows.map((r) => [r.nombre.toLowerCase(), r]));
    const periodosBD = new Map((await db.query('SELECT codigo, estado FROM periodos')).rows.map((p) => [p.codigo, p.estado]));
    const programas = (await db.query('SELECT id, nombre FROM programas')).rows;
    const programaPorNombre = new Map(programas.map((p) => [sinTilde(p.nombre), p]));
    const programaPorId = new Map(programas.map((p) => [p.id, p]));
    const docs = filas.map((f) => f.documento.replace(/[.\s]/g, '')).filter(Boolean);
    const relacionados = (await db.query(
        `SELECT u.id, u.username, u.nombre_completo, u.email, u.tipo_documento, u.documento, u.telefono, u.programa_id, r.nombre AS rol
         FROM usuarios u JOIN roles r ON r.id = u.rol_id
         WHERE LOWER(u.username) = ANY($1) OR LOWER(u.email) = ANY($2) OR u.documento = ANY($3)`,
        [filas.map((f) => f.username.toLowerCase()), filas.map((f) => f.email.toLowerCase()), docs]
    )).rows;
    const porUsuario = new Map(relacionados.map((u) => [u.username.toLowerCase(), u]));
    const duenoCorreo = new Map(relacionados.map((u) => [u.email.toLowerCase(), u.id]));
    const duenoDoc = new Map(relacionados.filter((u) => u.documento).map((u) => [u.documento, u.id]));
    const enArchivo = { u: new Set(), e: new Set(), d: new Set() };

    const revisadas = filas.map((f) => {
        const u = f.username.toLowerCase();
        const actual = porUsuario.get(u) || null;
        const avisos = [];
        // En un usuario existente, documento/teléfono/programa vacíos = sin cambio
        const entrada = {
            nombre_completo: f.nombre, email: f.email,
            tipo_documento: f.documento ? f.tipo_documento : actual?.tipo_documento,
            documento: f.documento || actual?.documento,
            telefono: f.telefono || actual?.telefono
        };
        const { errores, datos } = validarPersona(entrada);
        if (!RE_USUARIO.test(f.username)) errores.unshift('Usuario inválido (letras, números, . - _; 3 a 40)');
        else if (enArchivo.u.has(u)) errores.unshift('Usuario repetido en el archivo');
        const id = actual?.id ?? null;
        if (duenoCorreo.has(datos.email) && duenoCorreo.get(datos.email) !== id) errores.push('El correo ya pertenece a otro usuario');
        else if (enArchivo.e.has(datos.email)) errores.push('Correo repetido en el archivo');
        if (datos.documento && duenoDoc.has(datos.documento) && duenoDoc.get(datos.documento) !== id) errores.push('El documento ya pertenece a otro usuario');
        else if (datos.documento && enArchivo.d.has(datos.documento)) errores.push('Documento repetido en el archivo');

        let rolNombre;
        let rolId = null;
        if (actual) {
            rolNombre = actual.rol;
            if (f.rol && f.rol.toLowerCase() !== actual.rol.toLowerCase()) avisos.push(`El rol no se cambia desde Excel (se mantiene ${actual.rol})`);
            if (f.clave) avisos.push('La clave no se cambia desde Excel (usa el botón Editar)');
        } else {
            const r = roles.get(f.rol.toLowerCase());
            if (!r) errores.push('Rol inválido (Estudiante, Docente o Administrador)');
            rolNombre = r?.nombre || f.rol;
            rolId = r?.id ?? null;
            if (f.clave && f.clave.length < 8) errores.push('La clave temporal debe tener al menos 8 caracteres');
        }

        // Programa: solo estudiantes. Vacío en un existente = se mantiene el actual
        let programa = actual?.programa_id ? programaPorId.get(actual.programa_id) : null;
        if (rolNombre === 'Estudiante' && f.programa) {
            programa = programaPorNombre.get(sinTilde(f.programa)) || null;
            if (!programa) errores.push('Programa no encontrado: elígelo de la lista');
        } else if (rolNombre !== 'Estudiante' && f.programa) {
            avisos.push('El programa solo aplica a estudiantes (se ignora)');
        }
        if (f.periodo && !RE_PERIODO.test(f.periodo)) errores.push('Periodo inválido (ej. 2026-B)');
        else if (f.periodo && rolNombre === 'Estudiante' && !programa) errores.push('Para matricular hay que indicar el programa del estudiante');
        else if (f.periodo && rolNombre === 'Estudiante' && periodosBD.get(f.periodo) !== 'abierto') {
            errores.push(periodosBD.has(f.periodo)
                ? `El periodo ${f.periodo} está cerrado`
                : `El periodo ${f.periodo} no existe en el catálogo de periodos`);
        }
        else if (f.periodo && rolNombre !== 'Estudiante') avisos.push('El periodo solo aplica a estudiantes (se ignora)');
        const periodo = rolNombre === 'Estudiante' && programa && RE_PERIODO.test(f.periodo) ? f.periodo : null;

        // Qué cambia en un usuario existente
        const cambios = [];
        if (actual) {
            const comparar = (campo, antes, despues) => { if ((antes ?? '') !== (despues ?? '')) cambios.push({ campo, antes: antes ?? '', despues: despues ?? '' }); };
            comparar('Nombre', actual.nombre_completo, datos.nombre_completo);
            comparar('Correo', actual.email.toLowerCase(), datos.email);
            comparar('Tipo documento', actual.tipo_documento, datos.tipo_documento);
            comparar('Documento', actual.documento, datos.documento);
            comparar('Teléfono', actual.telefono, datos.telefono);
            if (rolNombre === 'Estudiante') comparar('Programa', programaPorId.get(actual.programa_id)?.nombre, programa?.nombre);
        }
        if (periodo) cambios.push({ campo: 'Matrícula', antes: '', despues: `${programa.nombre} · ${periodo}` });

        enArchivo.u.add(u);
        if (datos.email) enArchivo.e.add(datos.email);
        if (datos.documento) enArchivo.d.add(datos.documento);
        const accion = errores.length ? 'error' : !actual ? 'crear' : cambios.length ? 'actualizar' : 'sin cambios';
        return { fila: f.fila, username: f.username, actual, accion, rolNombre, rolId, programa, periodo, clave: f.clave, datos, cambios, avisos, errores };
    });

    const cuenta = (a) => revisadas.filter((r) => r.accion === a).length;
    const resumen = { crear: cuenta('crear'), actualizar: cuenta('actualizar'), sinCambios: cuenta('sin cambios'), errores: cuenta('error') };
    if (req.query.confirmar !== '1' || resumen.errores || !(resumen.crear + resumen.actualizar)) {
        return res.json({
            success: true, confirmado: false, resumen, conErrores: resumen.errores,
            filas: revisadas.map((r) => ({ fila: r.fila, username: r.username, nombre: r.datos.nombre_completo, rol: r.rolNombre, accion: r.accion,
                documento: r.datos.documento, programa: r.programa?.nombre || null, periodo: r.periodo, cambios: r.cambios, avisos: r.avisos, errores: r.errores }))
        });
    }

    // Todo o nada: si algo falla, no se guarda ningún cambio
    const creados = [];
    let actualizados = 0;
    try {
        await conTransaccion(async (cliente) => {
            for (const r of revisadas) {
                if (r.accion === 'sin cambios') continue;
                let id = r.actual?.id;
                if (r.accion === 'crear') {
                    const clave = r.clave || claveTemporal();
                    id = (await cliente.query(
                        `INSERT INTO usuarios (username, password_hash, nombre_completo, email, tipo_documento, documento, telefono, rol_id, programa_id, debe_cambiar_clave)
                         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE) RETURNING id`,
                        [r.username.toLowerCase(), await bcrypt.hash(clave, 10), r.datos.nombre_completo, r.datos.email, r.datos.tipo_documento,
                         r.datos.documento, r.datos.telefono, r.rolId, r.rolNombre === 'Estudiante' ? r.programa?.id || null : null]
                    )).rows[0].id;
                    creados.push({ username: r.username.toLowerCase(), nombre: r.datos.nombre_completo, rol: r.rolNombre, clave_generada: r.clave ? null : clave });
                } else {
                    await cliente.query(
                        `UPDATE usuarios SET nombre_completo = $2, email = $3, tipo_documento = $4, documento = $5, telefono = $6, programa_id = $7 WHERE id = $1`,
                        [id, r.datos.nombre_completo, r.datos.email, r.datos.tipo_documento, r.datos.documento, r.datos.telefono,
                         r.rolNombre === 'Estudiante' ? r.programa?.id || null : null]
                    );
                    actualizados++;
                }
                if (r.periodo) {
                    await verificarPeriodoAbierto(cliente, r.periodo);
                    const matRes = await cliente.query(
                        `INSERT INTO matriculas (estudiante_id, asignatura_id, periodo)
                         SELECT $1, pa.asignatura_id, $3 FROM programa_asignaturas pa WHERE pa.programa_id = $2 AND pa.nivel = 1
                         ON CONFLICT DO NOTHING RETURNING id, asignatura_id`,
                        [id, r.programa.id, r.periodo]
                    );
                    for (const row of matRes.rows) {
                        await registrarAuditoria(cliente, {
                            usuarioId: req.user.id,
                            accion: 'matriculada',
                            matriculaId: row.id,
                            estudianteId: id,
                            asignaturaId: row.asignatura_id,
                            periodo: r.periodo,
                            snapshot: { lote_usuarios: true }
                        });
                    }
                }
            }
        });
    } catch (e) {
        if (e.code === '23505') return res.status(409).json({ success: false, message: 'Algún usuario, correo o documento se repite con otro usuario. No se guardó ningún cambio.' });
        if (e.code === '23503') return res.status(400).json({ success: false, message: 'Algún periodo o programa no existe. No se guardó ningún cambio.' });
        throw e;
    }
    const partes = [creados.length && `${creados.length} usuario(s) creado(s)`, actualizados && `${actualizados} actualizado(s)`].filter(Boolean);
    res.status(201).json({ success: true, confirmado: true, message: partes.join(' y '), creados, actualizados });
});

// Quién ve qué: cada matrícula activa con su estudiante, asignatura, curso y docente
async function listaMatriculas() {
    return (await db.query(
        `SELECT m.id, m.periodo, e.id AS estudiante_id, e.username AS usuario, e.nombre_completo AS estudiante, e.tipo_documento, e.documento,
                a.id AS asignatura_id, a.nombre AS asignatura, p.nombre AS curso, d.nombre_completo AS docente
         FROM matriculas m
         JOIN usuarios e ON e.id = m.estudiante_id
         JOIN asignaturas a ON a.id = m.asignatura_id
         LEFT JOIN programas p ON p.id = e.programa_id
         LEFT JOIN usuarios d ON d.id = a.docente_id
         WHERE m.estado = 'activa'
         ORDER BY m.periodo DESC, a.nombre, e.nombre_completo`
    )).rows;
}

const MAX_ESTUDIANTES_MASIVA = 200;
const idempotenciaMasiva = new Map();
const enVueloMasiva = new Map();

async function registrarAuditoria(cli, { usuarioId, accion, matriculaId = null, estudianteId = null, asignaturaId = null, periodo = null, motivo = null, snapshot = null }) {
    await cli.query(
        `INSERT INTO auditoria_matriculas (usuario_id, accion, matricula_id, estudiante_id, asignatura_id, periodo, motivo, snapshot)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [usuarioId || null, accion, matriculaId, estudianteId, asignaturaId, periodo, motivo ? String(motivo).slice(0, 200) : null, snapshot ? JSON.stringify(snapshot) : null]
    );
}

async function verificarPeriodoAbierto(cli, periodo) {
    if (!/^\d{4}-[AB]$/.test(periodo)) {
        throw httpError(400, 'Periodo inválido: usa el formato 2026-A o 2026-B');
    }
    const r = await cli.query('SELECT codigo, estado FROM periodos WHERE codigo = $1', [periodo]);
    if (!r.rows.length) {
        throw httpError(409, `El periodo ${periodo} no existe en el catálogo. Crea el periodo en el panel de periodos para habilitar matrículas.`);
    }
    if (r.rows[0].estado !== 'abierto') {
        throw httpError(409, `El periodo ${periodo} está cerrado. No se permiten cambios en matrículas.`);
    }
    return r.rows[0];
}

// Valida que las asignaturas existan y pertenezcan al programa indicado o sean generales (sin programa en la malla)
async function validarAsignaturasParaPrograma(cli, asignaturaIds, programaId) {
    const ids = [...new Set((asignaturaIds || []).map((x) => parseInt(x, 10)).filter((n) => n > 0))];
    if (!ids.length) return { validas: [], invalidas: [] };
    const r = await cli.query(
        `SELECT a.id, a.nombre,
                EXISTS (SELECT 1 FROM programa_asignaturas pa WHERE pa.asignatura_id = a.id) AS tiene_programas,
                EXISTS (SELECT 1 FROM programa_asignaturas pa WHERE pa.asignatura_id = a.id AND pa.programa_id = $2) AS en_programa
         FROM asignaturas a
         WHERE a.id = ANY($1::int[])`,
        [ids, programaId || 0]
    );
    const encontradas = new Map(r.rows.map((x) => [x.id, x]));
    const validas = [];
    const invalidas = [];
    for (const id of ids) {
        const asig = encontradas.get(id);
        if (!asig) {
            invalidas.push({ id, motivo: 'La asignatura no existe' });
        } else if (asig.tiene_programas && !asig.en_programa) {
            invalidas.push({ id, nombre: asig.nombre, motivo: 'No pertenece al programa del estudiante' });
        } else {
            validas.push(asig);
        }
    }
    return { validas, invalidas };
}

// Endpoint liviano de estudiantes para combobox/buscador sin depender de /api/admin/resumen
app.get('/api/admin/estudiantes', auth, rol('Administrador'), async (req, res) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const soloActivos = req.query.activos === '1' || req.query.activos === 'true';
    const params = [];
    const filtros = [`r.nombre = 'Estudiante'`];
    if (soloActivos) {
        filtros.push(`u.estado_cuenta = 'ACTIVO'`, `u.estado_academico = 'ACTIVO'`);
    }
    if (q) {
        params.push(`%${q}%`);
        const idx = params.length;
        filtros.push(`(LOWER(u.nombre_completo) LIKE $${idx} OR LOWER(u.username) LIKE $${idx} OR COALESCE(u.documento, '') LIKE $${idx})`);
    }
    const r = await db.query(
        `SELECT u.id, u.username, u.nombre_completo, u.tipo_documento, u.documento, u.telefono,
                u.programa_id, p.nombre AS programa, p.unidad AS programa_unidad,
                u.estado_academico, u.estado_cuenta,
                EXISTS (SELECT 1 FROM cartera_matriculas cm WHERE cm.estudiante_id = u.id) AS tiene_modulos
         FROM usuarios u
         JOIN roles r ON r.id = u.rol_id
         LEFT JOIN programas p ON p.id = u.programa_id
         WHERE ${filtros.join(' AND ')}
         ORDER BY u.nombre_completo`,
        params
    );

    const avancePorEst = new Map();
    if (r.rows.length) {
        const estIds = r.rows.map((u) => u.id);
        const histRes = await db.query(
            `SELECT m.estudiante_id, m.asignatura_id, m.periodo, m.estado, pa.nivel,
                    MAX(CASE WHEN c.corte = 1 THEN c.nota END) AS c1,
                    MAX(CASE WHEN c.corte = 2 THEN c.nota END) AS c2,
                    MAX(CASE WHEN c.corte = 3 THEN c.nota END) AS c3
             FROM matriculas m
             JOIN usuarios u ON u.id = m.estudiante_id
             JOIN programa_asignaturas pa ON pa.programa_id = u.programa_id AND pa.asignatura_id = m.asignatura_id
             LEFT JOIN calificaciones c ON c.matricula_id = m.id
             WHERE m.estudiante_id = ANY($1::int[]) AND m.estado = 'activa'
             GROUP BY m.id, m.estudiante_id, m.asignatura_id, m.periodo, m.estado, pa.nivel`,
            [estIds]
        );
        const filasPorEst = new Map();
        for (const row of histRes.rows) {
            if (!filasPorEst.has(row.estudiante_id)) filasPorEst.set(row.estudiante_id, []);
            filasPorEst.get(row.estudiante_id).push(row);
        }
        for (const [estId, filas] of filasPorEst) {
            const { aprobadasIds } = evaluarHistorialAsignaturas(filas);
            const nivelActual = filas.reduce((max, f) => Math.max(max, Number(f.nivel) || 0), 0) || null;
            avancePorEst.set(estId, { aprobadas: aprobadasIds.size, nivel_actual: nivelActual });
        }
    }

    const estudiantes = r.rows.map((u) => {
        const av = avancePorEst.get(u.id);
        return {
            ...u,
            aprobadas: av ? av.aprobadas : 0,
            nivel_actual: av ? av.nivel_actual : null
        };
    });
    res.json({ success: true, estudiantes });
});

// Gestión de periodos académicos (catálogo oficial)
app.get('/api/admin/periodos', auth, rol('Administrador'), async (req, res) => {
    const actual = periodoActual();
    const r = await db.query(
        `SELECT p.codigo, p.estado, p.creado_en, p.cerrado_en,
                (SELECT COUNT(*)::int FROM matriculas m WHERE m.periodo = p.codigo AND m.estado = 'activa') AS matriculas_activas
         FROM periodos p
         ORDER BY p.codigo DESC`
    );
    const periodoActualExiste = r.rows.some((p) => p.codigo === actual);
    res.json({
        success: true,
        periodoActual: actual,
        periodoActualExiste,
        aviso: periodoActualExiste ? null : `El periodo actual (${actual}) aún no existe. Crea el periodo en el panel de periodos para matricular.`,
        periodos: r.rows
    });
});

app.post('/api/admin/periodos', auth, rol('Administrador'), async (req, res) => {
    const codigo = String(req.body?.codigo || '').trim().toUpperCase();
    const estado = String(req.body?.estado || 'abierto').trim().toLowerCase();
    if (!/^\d{4}-[AB]$/.test(codigo)) {
        return res.status(400).json({ success: false, message: 'Código de periodo inválido (usa YYYY-A o YYYY-B)' });
    }
    if (!['abierto', 'cerrado'].includes(estado)) {
        return res.status(400).json({ success: false, message: 'Estado de periodo inválido (abierto o cerrado)' });
    }
    try {
        const creado = await conTransaccion(async (cli) => {
            const ins = await cli.query(
                `INSERT INTO periodos (codigo, estado, cerrado_en)
                 VALUES ($1, $2, CASE WHEN $2 = 'cerrado' THEN NOW() ELSE NULL END)
                 RETURNING codigo, estado, creado_en, cerrado_en`,
                [codigo, estado]
            );
            await registrarAuditoria(cli, {
                usuarioId: req.user.id,
                accion: 'periodo_creado',
                periodo: codigo,
                snapshot: { codigo, estado }
            });
            return ins.rows[0];
        });
        res.status(201).json({ success: true, periodo: creado, message: `Periodo ${codigo} creado (${estado}).` });
    } catch (e) {
        if (e.code === '23505') return res.status(409).json({ success: false, message: `El periodo ${codigo} ya existe` });
        throw e;
    }
});

app.patch('/api/admin/periodos/:codigo', auth, rol('Administrador'), async (req, res) => {
    const codigo = String(req.params.codigo || '').trim().toUpperCase();
    const estado = String(req.body?.estado || '').trim().toLowerCase();
    if (!/^\d{4}-[AB]$/.test(codigo)) {
        return res.status(400).json({ success: false, message: 'Código de periodo inválido' });
    }
    if (!['abierto', 'cerrado'].includes(estado)) {
        return res.status(400).json({ success: false, message: 'El estado debe ser abierto o cerrado' });
    }
    const actualizado = await conTransaccion(async (cli) => {
        const cur = await cli.query('SELECT codigo, estado FROM periodos WHERE codigo = $1 FOR UPDATE', [codigo]);
        if (!cur.rows.length) throw httpError(404, `Periodo ${codigo} no encontrado`);
        if (estado === 'cerrado') {
            const otros = await cli.query(`SELECT COUNT(*)::int AS total FROM periodos WHERE estado = 'abierto' AND codigo <> $1`, [codigo]);
            if (otros.rows[0].total === 0) {
                throw httpError(409, 'No puedes cerrar el único periodo abierto. Abre o crea otro periodo primero.');
            }
        }
        const upd = await cli.query(
            `UPDATE periodos
             SET estado = $2, cerrado_en = CASE WHEN $2 = 'cerrado' THEN NOW() ELSE NULL END
             WHERE codigo = $1
             RETURNING codigo, estado, creado_en, cerrado_en`,
            [codigo, estado]
        );
        if (cur.rows[0].estado !== estado) {
            await registrarAuditoria(cli, {
                usuarioId: req.user.id,
                accion: estado === 'cerrado' ? 'periodo_cerrado' : 'periodo_abierto',
                periodo: codigo,
                motivo: req.body?.motivo || null,
                snapshot: { anterior: cur.rows[0].estado, nuevo: estado }
            });
        }
        return upd.rows[0];
    });
    res.json({ success: true, periodo: actualizado, message: `Periodo ${codigo} ${estado === 'abierto' ? 'abierto' : 'cerrado'}.` });
});

app.get('/api/admin/matriculas', auth, rol('Administrador'), async (req, res) => {
    res.json({ success: true, matriculas: await listaMatriculas() });
});

// Contexto académico completo de un estudiante para matricular (programa, avance, historial por materia y carga del periodo)
app.get('/api/admin/matriculas/estudiante/:id', auth, rol('Administrador'), async (req, res) => {
    const estudianteId = parseInt(req.params.id, 10) || 0;
    const periodo = String(req.query.periodo || '').trim().toUpperCase() || periodoActual();
    if (!/^\d{4}-[AB]$/.test(periodo)) {
        return res.status(400).json({ success: false, message: 'Periodo inválido: usa el formato 2026-A o 2026-B' });
    }
    const estRes = await db.query(
        `SELECT u.id, u.username, u.nombre_completo, u.tipo_documento, u.documento,
                u.programa_id, p.nombre AS programa, p.tipo AS programa_tipo, p.unidad AS programa_unidad,
                u.jornada, u.municipio, u.estado_academico, u.estado_cuenta, u.motivo_estado
         FROM usuarios u
         JOIN roles r ON r.id = u.rol_id
         LEFT JOIN programas p ON p.id = u.programa_id
         WHERE u.id = $1 AND r.nombre = 'Estudiante'`,
        [estudianteId]
    );
    if (!estRes.rows.length) {
        return res.status(404).json({ success: false, message: 'Estudiante no encontrado' });
    }
    const est = estRes.rows[0];
    await asegurarAsistencias();
    const [mallaRes, matsRes] = await Promise.all([
        est.programa_id
            ? db.query('SELECT asignatura_id, nivel FROM programa_asignaturas WHERE programa_id = $1', [est.programa_id])
            : Promise.resolve({ rows: [] }),
        db.query(
            `SELECT m.id, m.asignatura_id, m.periodo, m.estado, m.fecha_retiro, m.motivo_retiro,
                    a.nombre AS asignatura, d.nombre_completo AS docente,
                    MAX(CASE WHEN c.corte = 1 THEN c.nota END) AS c1,
                    MAX(CASE WHEN c.corte = 2 THEN c.nota END) AS c2,
                    MAX(CASE WHEN c.corte = 3 THEN c.nota END) AS c3,
                    COUNT(DISTINCT c.id)::int AS notas_count,
                    (SELECT COUNT(*)::int FROM asistencias asis WHERE asis.matricula_id = m.id) AS asistencias_count
             FROM matriculas m
             JOIN asignaturas a ON a.id = m.asignatura_id
             LEFT JOIN usuarios d ON d.id = a.docente_id
             LEFT JOIN calificaciones c ON c.matricula_id = m.id
             WHERE m.estudiante_id = $1
             GROUP BY m.id, m.asignatura_id, m.periodo, m.estado, m.fecha_retiro, m.motivo_retiro, a.nombre, d.nombre_completo
             ORDER BY m.periodo DESC, a.nombre`,
            [estudianteId]
        )
    ]);

    const nivelPorAsig = new Map(mallaRes.rows.map((r) => [r.asignatura_id, r.nivel]));
    const { historial, aprobadasIds } = evaluarHistorialAsignaturas(matsRes.rows);
    const cargaPeriodo = [];
    const retiradasPeriodo = [];

    for (const row of matsRes.rows) {
        if (row.periodo !== periodo) continue;
        const info = resumenNotas(row.c1, row.c2, row.c3);
        const item = {
            id: row.id,
            asignatura_id: row.asignatura_id,
            asignatura: row.asignatura,
            docente: row.docente,
            nivel: nivelPorAsig.get(row.asignatura_id) ?? null,
            definitiva: info.completa ? info.acumulado : null,
            estado: info.estado,
            estado_matricula: row.estado,
            notas_count: row.notas_count,
            asistencias_count: row.asistencias_count,
            fecha_retiro: row.fecha_retiro,
            motivo_retiro: row.motivo_retiro
        };
        if (row.estado === 'activa') cargaPeriodo.push(item);
        else retiradasPeriodo.push(item);
    }

    const totalMalla = mallaRes.rows.length;
    const aprobadas = est.estado_academico === 'GRADUADO'
        ? totalMalla
        : mallaRes.rows.filter((r) => aprobadasIds.has(r.asignatura_id)).length;

    res.json({
        success: true,
        periodo,
        estudiante: {
            ...est,
            programa_oficial: est.programa ? nombrePrograma(est.programa, est.programa_tipo) : null
        },
        avance: { aprobadas, totalMalla },
        historial,
        cargaPeriodo,
        retiradasPeriodo
    });
});

// Docente válido y activo por id (o null = sin docente)
async function docenteValido(cliente, docenteId) {
    if (!docenteId) return null;
    const r = await cliente.query(
        `SELECT u.id, u.estado_cuenta FROM usuarios u JOIN roles r ON r.id = u.rol_id WHERE u.id = $1 AND r.nombre = 'Docente'`,
        [docenteId]
    );
    if (!r.rows.length) throw httpError(400, 'El docente elegido no existe o no tiene rol Docente');
    if (r.rows[0].estado_cuenta !== 'ACTIVO') throw httpError(409, 'El docente elegido está inactivo; elige un docente activo');
    return r.rows[0].id;
}

// Editar una asignatura: nombre y docente (en qué cursos está lo define la malla curricular)
app.put('/api/admin/asignaturas/:id', auth, rol('Administrador'), async (req, res) => {
    const id = parseInt(req.params.id, 10) || 0;
    const b = req.body || {};
    const nombre = String(b.nombre ?? '').trim().replace(/\s+/g, ' ');
    if (nombre.length < 2 || nombre.length > 150) return res.status(400).json({ success: false, message: 'El nombre debe tener entre 2 y 150 caracteres' });
    const docente = await docenteValido(db, b.docente_id ? parseInt(b.docente_id, 10) || 0 : null);
    try {
        const r = await db.query('UPDATE asignaturas SET nombre = $2, docente_id = $3 WHERE id = $1', [id, nombre, docente]);
        if (!r.rowCount) return res.status(404).json({ success: false, message: 'Asignatura no encontrada' });
        res.json({ success: true, message: 'Asignatura actualizada' });
    } catch (e) {
        if (e.code === '23505') return res.status(409).json({ success: false, message: 'Ya existe otra asignatura con ese nombre' });
        if (e.code === '23503') return res.status(400).json({ success: false, message: 'Curso inválido' });
        throw e;
    }
});

// Cursos de una asignatura según la malla, como texto ("Auxiliar en Enfermería / Curso de Belleza")
const SQL_CURSOS_ASIG = `(SELECT string_agg(p.nombre, ' / ' ORDER BY p.nombre) FROM programa_asignaturas pa
                          JOIN programas p ON p.id = pa.programa_id WHERE pa.asignatura_id = a.id)`;

// Excel de cursos, asignaturas y matrículas (para consultar o corregir y volver a subir)
app.get('/api/admin/academico/exportar', auth, rol('Administrador'), async (req, res) => {
    const asignaturas = (await db.query(
        `SELECT a.id, a.nombre, ${SQL_CURSOS_ASIG} AS curso, d.username AS docente_usuario, d.nombre_completo AS docente,
                (SELECT COUNT(*) FROM matriculas m WHERE m.asignatura_id = a.id AND m.estado = 'activa')::int AS estudiantes
         FROM asignaturas a LEFT JOIN usuarios d ON d.id = a.docente_id
         ORDER BY curso NULLS LAST, a.nombre`
    )).rows;
    const cursos = (await db.query('SELECT nombre FROM programas ORDER BY nombre')).rows.map((p) => p.nombre);
    const docentes = (await db.query(`SELECT u.username FROM usuarios u JOIN roles r ON r.id = u.rol_id WHERE r.nombre = 'Docente' ORDER BY u.username`)).rows.map((u) => u.username);
    const matriculas = (await listaMatriculas()).map((m) => ({ ...m, documento: m.documento ? `${m.tipo_documento || ''} ${m.documento}`.trim() : '' }));
    const hoy = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
    await excel.enviar(res, excel.plantillaAcademico({ asignaturas, matriculas, cursos, docentes }), `cursos-y-matriculas-cepdeco-${hoy}.xlsx`);
});

// Carga del Excel académico: sin ?confirmar=1 muestra la vista previa; con confirmar aplica todo o nada
app.post('/api/admin/academico/lote', auth, rol('Administrador'), subirExcel, async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ success: false, message: 'Selecciona un archivo de Excel' });
    const leido = excel.leerAcademico(await excel.leer(req.body));
    if (leido.error) return res.status(400).json({ success: false, message: leido.error });

    const sinTilde = (t) => String(t ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
    const cursos = (await db.query('SELECT id, nombre FROM programas')).rows;
    const cursoPorNombre = new Map(cursos.map((c) => [sinTilde(c.nombre), c]));
    const docentes = (await db.query(`SELECT u.id, u.username, u.nombre_completo FROM usuarios u JOIN roles r ON r.id = u.rol_id WHERE r.nombre = 'Docente'`)).rows;
    const docentePorUsuario = new Map(docentes.map((d) => [d.username.toLowerCase(), d]));
    const docentePorId = new Map(docentes.map((d) => [d.id, d]));
    const asigBD = (await db.query(`SELECT a.id, a.nombre, a.docente_id, ${SQL_CURSOS_ASIG} AS cursos FROM asignaturas a`)).rows;
    const asigPorId = new Map(asigBD.map((a) => [a.id, a]));
    const asigPorNombre = new Map(asigBD.map((a) => [sinTilde(a.nombre), a]));

    // 1) Asignaturas: con ID = actualizar; sin ID = crear
    const nombresArchivo = new Map();
    const asignaturas = leido.asignaturas.map((f) => {
        const errores = [];
        const id = f.id ? parseInt(f.id, 10) : null;
        const actual = id ? asigPorId.get(id) : null;
        if (f.id && !actual) errores.push(`No existe una asignatura con ID ${f.id}. Para crear una, deja el ID vacío`);
        if (f.nombre.length < 2 || f.nombre.length > 150) errores.push('El nombre debe tener entre 2 y 150 caracteres');
        const clave = sinTilde(f.nombre);
        const otra = asigPorNombre.get(clave);
        if (f.nombre && otra && otra.id !== actual?.id) errores.push('Ya existe otra asignatura con ese nombre');
        else if (nombresArchivo.has(clave)) errores.push('Nombre repetido en el archivo');
        nombresArchivo.set(clave, true);
        // Asignatura nueva: un curso (se agrega a su primer semestre o mes). Existente: los cursos no se cambian por Excel.
        const curso = !actual && f.curso ? cursoPorNombre.get(sinTilde(f.curso)) : null;
        if (!actual && f.curso && !curso) errores.push('Curso no encontrado: elígelo de la lista');
        if (actual && sinTilde(f.curso) !== sinTilde(actual.cursos)) errores.push('Los cursos de una asignatura vienen de la malla curricular y no se cambian por Excel');
        const docente = f.docente ? docentePorUsuario.get(f.docente.toLowerCase()) : null;
        if (f.docente && !docente) errores.push('Docente no encontrado: usa el usuario de un docente (de la lista)');
        const cambios = [];
        if (actual) {
            const c = (campo, antes, despues) => { if ((antes ?? '') !== (despues ?? '')) cambios.push({ campo, antes: antes ?? '', despues: despues ?? '' }); };
            c('Nombre', actual.nombre, f.nombre);
            c('Docente', docentePorId.get(actual.docente_id)?.nombre_completo, docente?.nombre_completo);
        }
        const accion = errores.length ? 'error' : !actual ? 'crear' : cambios.length ? 'actualizar' : 'sin cambios';
        return { fila: f.fila, id: actual?.id ?? null, nombre: f.nombre, curso, docente, accion, cambios, errores, avisos: [] };
    });
    const nuevasAsig = new Map(asignaturas.filter((a) => a.accion === 'crear').map((a) => [sinTilde(a.nombre), a]));
    // Nombre vigente de cada asignatura después de los cambios del archivo
    const asigFinal = new Map(asigBD.map((a) => [sinTilde(a.nombre), a.id]));
    asignaturas.filter((a) => a.accion === 'actualizar').forEach((a) => { asigFinal.set(sinTilde(a.nombre), a.id); });

    // 2) Matrículas: solo se agregan (nunca se borran, para no perder notas)
    const usuarios = [...new Set(leido.matriculas.map((m) => m.usuario.toLowerCase()))];
    const estudiantes = new Map((await db.query(
        `SELECT u.id, u.username, u.nombre_completo FROM usuarios u JOIN roles r ON r.id = u.rol_id
         WHERE r.nombre = 'Estudiante' AND LOWER(u.username) = ANY($1)`, [usuarios]
    )).rows.map((u) => [u.username.toLowerCase(), u]));
    const existentes = new Set((await db.query(`SELECT estudiante_id, asignatura_id, periodo FROM matriculas WHERE estado = 'activa'`)).rows.map((m) => `${m.estudiante_id}-${m.asignatura_id}-${m.periodo}`));
    const periodosBD = new Map((await db.query('SELECT codigo, estado FROM periodos')).rows.map((p) => [p.codigo, p.estado]));
    const enArchivo = new Set();
    const periodoPorDefecto = periodoActual();
    const matriculas = leido.matriculas.map((f) => {
        const errores = [];
        const avisos = [];
        const est = estudiantes.get(f.usuario.toLowerCase());
        if (!f.usuario) errores.push('Falta el usuario del estudiante');
        else if (!est) errores.push('No existe un estudiante con ese usuario');
        const clave = sinTilde(f.asignatura);
        const asigId = asigFinal.get(clave) ?? null;
        const nueva = nuevasAsig.get(clave);
        if (!f.asignatura) errores.push('Falta la asignatura');
        else if (!asigId && !nueva) errores.push('Asignatura no encontrada: elígela de la lista');
        const periodo = f.periodo || periodoPorDefecto;
        if (!RE_PERIODO.test(periodo)) errores.push('Periodo inválido (ej. 2026-B)');
        else if (periodosBD.get(periodo) !== 'abierto') {
            errores.push(periodosBD.has(periodo)
                ? `El periodo ${periodo} está cerrado`
                : `El periodo ${periodo} no existe en el catálogo de periodos`);
        }
        let accion = 'crear';
        if (est && asigId) {
            const k = `${est.id}-${asigId}-${periodo}`;
            if (existentes.has(k)) {
                accion = 'sin cambios';
                avisos.push(`Ya está matriculado en ${periodo}`);
            } else if (enArchivo.has(k)) { accion = 'sin cambios'; avisos.push('Fila repetida en el archivo'); }
            enArchivo.add(k);
        }
        if (errores.length) accion = 'error';
        return { fila: f.fila, usuario: f.usuario, estudiante: est?.nombre_completo || '', estudianteId: est?.id, asignatura: f.asignatura, asigId, nueva: nueva ? clave : null, periodo, accion, errores, avisos };
    });

    const cuenta = (lista, a) => lista.filter((x) => x.accion === a).length;
    const resumen = {
        asignaturas: { crear: cuenta(asignaturas, 'crear'), actualizar: cuenta(asignaturas, 'actualizar'), sinCambios: cuenta(asignaturas, 'sin cambios'), errores: cuenta(asignaturas, 'error') },
        matriculas: { crear: cuenta(matriculas, 'crear'), sinCambios: cuenta(matriculas, 'sin cambios'), errores: cuenta(matriculas, 'error') }
    };
    const errores = resumen.asignaturas.errores + resumen.matriculas.errores;
    const porHacer = resumen.asignaturas.crear + resumen.asignaturas.actualizar + resumen.matriculas.crear;
    const visible = (x) => x.accion !== 'sin cambios' || x.avisos.length;
    if (req.query.confirmar !== '1' || errores || !porHacer) {
        return res.json({
            success: true, confirmado: false, resumen,
            asignaturas: asignaturas.filter(visible).map((a) => ({ fila: a.fila, nombre: a.nombre, curso: a.curso?.nombre || null, docente: a.docente?.nombre_completo || null, accion: a.accion, cambios: a.cambios, errores: a.errores })),
            matriculas: matriculas.filter(visible).map((m) => ({ fila: m.fila, usuario: m.usuario, estudiante: m.estudiante, asignatura: m.asignatura, periodo: m.periodo, accion: m.accion, errores: m.errores, avisos: m.avisos }))
        });
    }

    try {
        await conTransaccion(async (cliente) => {
            const idNueva = new Map();
            for (const a of asignaturas) {
                if (a.accion === 'crear') {
                    const r = await cliente.query('INSERT INTO asignaturas (nombre, docente_id) VALUES ($1, $2) RETURNING id', [a.nombre, a.docente?.id || null]);
                    if (a.curso) await cliente.query('INSERT INTO programa_asignaturas (programa_id, asignatura_id, nivel) VALUES ($1, $2, 1)', [a.curso.id, r.rows[0].id]);
                    idNueva.set(sinTilde(a.nombre), r.rows[0].id);
                } else if (a.accion === 'actualizar') {
                    await cliente.query('UPDATE asignaturas SET nombre = $2, docente_id = $3 WHERE id = $1', [a.id, a.nombre, a.docente?.id || null]);
                }
            }
            const nuevas = matriculas.filter((m) => m.accion === 'crear');
            if (nuevas.length) {
                for (const per of new Set(nuevas.map((m) => m.periodo))) {
                    await verificarPeriodoAbierto(cliente, per);
                }
                const matRes = await cliente.query(
                    `INSERT INTO matriculas (estudiante_id, asignatura_id, periodo, estado)
                     SELECT t.est, t.asig, t.per, 'activa'
                     FROM unnest($1::int[], $2::int[], $3::varchar[]) AS t(est, asig, per)
                     ON CONFLICT (estudiante_id, asignatura_id, periodo) DO UPDATE
                     SET estado = 'activa', fecha_retiro = NULL, motivo_retiro = NULL
                     RETURNING id, estudiante_id, asignatura_id, periodo`,
                    [nuevas.map((m) => m.estudianteId), nuevas.map((m) => m.asigId ?? idNueva.get(m.nueva)), nuevas.map((m) => m.periodo)]
                );
                for (const row of matRes.rows) {
                    await registrarAuditoria(cliente, {
                        usuarioId: req.user.id,
                        accion: 'matriculada',
                        matriculaId: row.id,
                        estudianteId: row.estudiante_id,
                        asignaturaId: row.asignatura_id,
                        periodo: row.periodo,
                        snapshot: { lote_academico: true }
                    });
                }
            }
        });
    } catch (e) {
        if (e.code === '23505') return res.status(409).json({ success: false, message: 'Algún nombre de asignatura se repite. No se guardó ningún cambio.' });
        if (e.code === '23503') return res.status(400).json({ success: false, message: 'Algún periodo o referencia no existe. No se guardó ningún cambio.' });
        throw e;
    }
    const partes = [
        resumen.asignaturas.crear && `${resumen.asignaturas.crear} asignatura(s) creada(s)`,
        resumen.asignaturas.actualizar && `${resumen.asignaturas.actualizar} asignatura(s) actualizada(s)`,
        resumen.matriculas.crear && `${resumen.matriculas.crear} matrícula(s) nueva(s)`
    ].filter(Boolean);
    res.status(201).json({ success: true, confirmado: true, message: partes.join(', ') });
});

app.post('/api/admin/asignaturas', auth, rol('Administrador'), async (req, res) => {
    const b = req.body || {};
    const nombre = String(b.nombre ?? '').trim().replace(/\s+/g, ' ');
    const { docente_id, programa_id } = b;
    const nivel = parseInt(b.nivel, 10) || 1;
    if (nombre.length < 2 || nombre.length > 150) return res.status(400).json({ success: false, message: 'El nombre debe tener entre 2 y 150 caracteres' });
    if (nivel < 1 || nivel > 24) return res.status(400).json({ success: false, message: 'Semestre o mes inválido' });
    const norm = (t) => String(t ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
    const existentes = (await db.query('SELECT nombre FROM asignaturas')).rows;
    if (existentes.some((a) => norm(a.nombre) === norm(nombre))) {
        return res.status(409).json({ success: false, message: 'Esa asignatura ya existe' });
    }
    const docente = await docenteValido(db, docente_id ? parseInt(docente_id, 10) || 0 : null);
    try {
        await conTransaccion(async (cli) => {
            const r = await cli.query('INSERT INTO asignaturas (nombre, docente_id) VALUES ($1, $2) RETURNING id', [nombre, docente]);
            if (programa_id) await cli.query('INSERT INTO programa_asignaturas (programa_id, asignatura_id, nivel) VALUES ($1, $2, $3)', [programa_id, r.rows[0].id, nivel]);
        });
        res.status(201).json({ success: true, message: 'Asignatura creada' });
    } catch (e) {
        if (e.code === '23505') return res.status(409).json({ success: false, message: 'Esa asignatura ya existe' });
        if (e.code === '23503' || e.code === '22P02') return res.status(400).json({ success: false, message: 'Docente o curso inexistente' });
        throw e;
    }
});

// Matrícula individual: valida periodo abierto, estudiante activo, pertenencia al programa y materias aprobadas
app.post('/api/admin/matriculas', auth, rol('Administrador'), async (req, res) => {
    const b = req.body || {};
    const estudianteId = parseInt(b.estudiante_id, 10) || 0;
    const programaId = b.programa_id ? parseInt(b.programa_id, 10) || 0 : null;
    const asignaturaId = b.asignatura_id ? parseInt(b.asignatura_id, 10) || 0 : null;
    const asignaturaIdsRaw = Array.isArray(b.asignatura_ids)
        ? [...new Set(b.asignatura_ids.map((x) => parseInt(x, 10)).filter((n) => n > 0))]
        : [];
    const nivel = parseInt(b.nivel, 10) || 1;
    const periodo = String(b.periodo || '').trim().toUpperCase() || periodoActual();
    const actualizarPrograma = b.actualizar_programa === true;
    const permitirAprobadas = b.permitir_aprobadas === true;

    await verificarPeriodoAbierto(db, periodo);
    if (!programaId && !asignaturaId && !asignaturaIdsRaw.length) {
        return res.status(400).json({ success: false, message: 'Elige un curso o al menos una asignatura' });
    }

    const estRes = await db.query(
        `SELECT u.id, u.nombre_completo, u.programa_id, u.estado_cuenta, u.estado_academico
         FROM usuarios u JOIN roles r ON r.id = u.rol_id
         WHERE u.id = $1 AND r.nombre = 'Estudiante'`,
        [estudianteId]
    );
    if (!estRes.rows.length) return res.status(400).json({ success: false, message: 'Estudiante inválido' });
    const est = estRes.rows[0];
    if (est.estado_cuenta !== 'ACTIVO' || est.estado_academico !== 'ACTIVO') {
        return res.status(409).json({
            success: false,
            message: `No se puede matricular: el estudiante tiene estado académico ${est.estado_academico} y cuenta ${est.estado_cuenta}.`
        });
    }

    let curso = null;
    if (programaId) {
        const p = await db.query('SELECT nombre FROM programas WHERE id = $1', [programaId]);
        if (!p.rows.length) return res.status(400).json({ success: false, message: 'Curso inválido' });
        curso = p.rows[0].nombre;
    }

    const programaObjetivo = actualizarPrograma && programaId ? programaId : est.programa_id;
    let ids = [];
    if (asignaturaIdsRaw.length) {
        ids = asignaturaIdsRaw;
    } else if (asignaturaId) {
        ids = [asignaturaId];
    } else if (programaId) {
        if (!actualizarPrograma && est.programa_id && est.programa_id !== programaId) {
            return res.status(400).json({
                success: false,
                message: 'El curso indicado no coincide con el programa actual del estudiante (envía actualizar_programa: true para cambiarlo).'
            });
        }
        ids = (await db.query('SELECT asignatura_id AS id FROM programa_asignaturas WHERE programa_id = $1 AND nivel = $2', [programaId, nivel])).rows.map((a) => a.id);
    }
    if (!ids.length) {
        return res.status(400).json({ success: false, message: 'No hay asignaturas seleccionadas para matricular' });
    }

    const { validas, invalidas } = await validarAsignaturasParaPrograma(db, ids, programaObjetivo);
    if (invalidas.length) {
        const detalle = invalidas.map((x) => `${x.nombre || `ID ${x.id}`} (${x.motivo})`).join(', ');
        return res.status(400).json({
            success: false,
            invalidas,
            message: `Asignatura(s) inválida(s) para el programa del estudiante: ${detalle}`
        });
    }

    if (!permitirAprobadas) {
        const histRes = await db.query(
            `SELECT m.asignatura_id, m.periodo, m.estado,
                    MAX(CASE WHEN c.corte = 1 THEN c.nota END) AS c1,
                    MAX(CASE WHEN c.corte = 2 THEN c.nota END) AS c2,
                    MAX(CASE WHEN c.corte = 3 THEN c.nota END) AS c3
             FROM matriculas m LEFT JOIN calificaciones c ON c.matricula_id = m.id
             WHERE m.estudiante_id = $1 AND m.asignatura_id = ANY($2::int[]) AND m.estado = 'activa'
             GROUP BY m.id, m.asignatura_id, m.periodo, m.estado`,
            [estudianteId, validas.map((v) => v.id)]
        );
        const { aprobadasIds } = evaluarHistorialAsignaturas(histRes.rows);
        const yaAprobadas = validas.filter((v) => aprobadasIds.has(v.id));
        if (yaAprobadas.length) {
            return res.status(409).json({
                success: false,
                aprobadas: yaAprobadas.map((a) => ({ id: a.id, nombre: a.nombre })),
                message: `No puedes matricular asignaturas ya aprobadas: ${yaAprobadas.map((a) => a.nombre).join(', ')}.`
            });
        }
    }

    let nuevas = 0;
    let reactivadas = 0;
    let yaInscritas = 0;
    await conTransaccion(async (cli) => {
        if (actualizarPrograma && programaId && est.programa_id !== programaId) {
            await cli.query('UPDATE usuarios SET programa_id = $2 WHERE id = $1', [estudianteId, programaId]);
            await registrarAuditoria(cli, {
                usuarioId: req.user.id,
                accion: 'cambio_programa',
                estudianteId,
                periodo,
                snapshot: { programa_anterior: est.programa_id, programa_nuevo: programaId, programa_nombre: curso }
            });
        }
        const exRes = await cli.query(
            `SELECT id, asignatura_id, estado FROM matriculas
             WHERE estudiante_id = $1 AND asignatura_id = ANY($2::int[]) AND periodo = $3 FOR UPDATE`,
            [estudianteId, validas.map((v) => v.id), periodo]
        );
        const exMap = new Map(exRes.rows.map((r) => [r.asignatura_id, r]));

        for (const asig of validas) {
            const ex = exMap.get(asig.id);
            if (ex && ex.estado === 'activa') {
                yaInscritas++;
                continue;
            }
            if (ex && ex.estado === 'retirada') {
                await cli.query(
                    `UPDATE matriculas SET estado = 'activa', fecha_retiro = NULL, motivo_retiro = NULL WHERE id = $1`,
                    [ex.id]
                );
                const [nRes, aRes] = await Promise.all([
                    cli.query('SELECT COUNT(*)::int AS total FROM calificaciones WHERE matricula_id = $1', [ex.id]),
                    cli.query('SELECT COUNT(*)::int AS total FROM asistencias WHERE matricula_id = $1', [ex.id])
                ]);
                await registrarAuditoria(cli, {
                    usuarioId: req.user.id,
                    accion: 'reactivada',
                    matriculaId: ex.id,
                    estudianteId,
                    asignaturaId: asig.id,
                    periodo,
                    snapshot: {
                        asignatura: asig.nombre,
                        notas_conservadas: nRes.rows[0].total,
                        asistencias_conservadas: aRes.rows[0].total
                    }
                });
                reactivadas++;
                continue;
            }
            const ins = await cli.query(
                `INSERT INTO matriculas (estudiante_id, asignatura_id, periodo, estado)
                 VALUES ($1, $2, $3, 'activa')
                 ON CONFLICT (estudiante_id, asignatura_id, periodo) DO UPDATE
                 SET estado = 'activa', fecha_retiro = NULL, motivo_retiro = NULL
                 RETURNING id`,
                [estudianteId, asig.id, periodo]
            );
            await registrarAuditoria(cli, {
                usuarioId: req.user.id,
                accion: 'matriculada',
                matriculaId: ins.rows[0].id,
                estudianteId,
                asignaturaId: asig.id,
                periodo,
                snapshot: { asignatura: asig.nombre }
            });
            nuevas++;
        }
    });

    const partes = [
        curso && actualizarPrograma && est.programa_id !== programaId && `Programa actualizado a ${curso}`,
        nuevas > 0 && `${nuevas} asignatura(s) matriculada(s) en ${periodo}`,
        reactivadas > 0 && `${reactivadas} matrícula(s) reactivada(s) en ${periodo}`,
        yaInscritas > 0 && `${yaInscritas} ya estaba(n) activa(s)`
    ].filter(Boolean);
    res.status(201).json({
        success: true,
        nuevas,
        reactivadas,
        yaInscritas,
        message: (partes.join(' · ') || 'Sin cambios') + '.'
    });
});

// Planificación compartida entre dry-run (/masiva/previsualizar) y ejecución (/masiva)
async function planificarMasiva(b) {
    const periodo = String(b?.periodo || '').trim().toUpperCase() || periodoActual();
    await verificarPeriodoAbierto(db, periodo);

    const programaId = parseInt(b?.programa_id, 10) || 0;
    const nivel = parseInt(b?.nivel, 10) || 1;
    const omitirAprobadas = b?.omitir_aprobadas !== false;
    const actualizarPrograma = b?.actualizar_programa === true;
    const estudianteIds = Array.isArray(b?.estudiante_ids)
        ? [...new Set(b.estudiante_ids.map((x) => parseInt(x, 10)).filter((n) => n > 0))]
        : [];
    if (!programaId) throw httpError(400, 'Elige un curso o programa');
    if (!estudianteIds.length) throw httpError(400, 'Selecciona al menos un estudiante');
    if (estudianteIds.length > MAX_ESTUDIANTES_MASIVA) {
        throw httpError(400, `El tope por lote es de ${MAX_ESTUDIANTES_MASIVA} estudiantes (enviaste ${estudianteIds.length}).`);
    }

    const progRes = await db.query('SELECT id, nombre FROM programas WHERE id = $1', [programaId]);
    if (!progRes.rows.length) throw httpError(400, 'Curso inválido');
    const programaNombre = progRes.rows[0].nombre;

    const asigRaw = Array.isArray(b?.asignatura_ids)
        ? [...new Set(b.asignatura_ids.map((x) => parseInt(x, 10)).filter((n) => n > 0))]
        : [];
    const asigSolicitadas = asigRaw.length
        ? asigRaw
        : (await db.query('SELECT asignatura_id AS id FROM programa_asignaturas WHERE programa_id = $1 AND nivel = $2', [programaId, nivel])).rows.map((r) => r.id);
    if (!asigSolicitadas.length) throw httpError(400, 'No hay asignaturas configuradas para ese bloque');

    const { validas: materiasValidas, invalidas: materiasInvalidas } = await validarAsignaturasParaPrograma(db, asigSolicitadas, programaId);
    if (!materiasValidas.length) {
        throw httpError(400, 'Ninguna de las asignaturas indicadas es válida para el programa seleccionado');
    }

    const estRes = await db.query(
        `SELECT u.id, u.nombre_completo, u.programa_id, u.estado_cuenta, u.estado_academico
         FROM usuarios u JOIN roles r ON r.id = u.rol_id
         WHERE u.id = ANY($1::int[]) AND r.nombre = 'Estudiante'`,
        [estudianteIds]
    );
    const encontrados = new Map(estRes.rows.map((u) => [u.id, u]));
    const elegibles = [];
    const detalleExcluidos = [];

    for (const id of estudianteIds) {
        const u = encontrados.get(id);
        if (!u) {
            detalleExcluidos.push({ id, motivo: 'No existe o no tiene rol Estudiante' });
        } else if (u.estado_cuenta !== 'ACTIVO' || u.estado_academico !== 'ACTIVO') {
            detalleExcluidos.push({
                id: u.id,
                nombre: u.nombre_completo,
                motivo: `Estado ${u.estado_academico} / cuenta ${u.estado_cuenta}`
            });
        } else {
            elegibles.push(u);
        }
    }

    const aprobadasPorEst = new Map();
    const existentesPorEst = new Map();
    if (elegibles.length) {
        const elegibleIds = elegibles.map((e) => e.id);
        const asigIds = materiasValidas.map((m) => m.id);
        const [histRes, exRes] = await Promise.all([
            omitirAprobadas
                ? db.query(
                    `SELECT m.estudiante_id, m.asignatura_id, m.periodo, m.estado,
                            MAX(CASE WHEN c.corte = 1 THEN c.nota END) AS c1,
                            MAX(CASE WHEN c.corte = 2 THEN c.nota END) AS c2,
                            MAX(CASE WHEN c.corte = 3 THEN c.nota END) AS c3
                     FROM matriculas m JOIN calificaciones c ON c.matricula_id = m.id
                     WHERE m.estudiante_id = ANY($1::int[]) AND m.asignatura_id = ANY($2::int[]) AND m.estado = 'activa'
                     GROUP BY m.id, m.estudiante_id, m.asignatura_id, m.periodo, m.estado`,
                    [elegibleIds, asigIds]
                )
                : Promise.resolve({ rows: [] }),
            db.query(
                `SELECT id, estudiante_id, asignatura_id, estado
                 FROM matriculas
                 WHERE estudiante_id = ANY($1::int[]) AND asignatura_id = ANY($2::int[]) AND periodo = $3`,
                [elegibleIds, asigIds, periodo]
            )
        ]);

        const filasPorEst = new Map();
        for (const row of histRes.rows) {
            if (!filasPorEst.has(row.estudiante_id)) filasPorEst.set(row.estudiante_id, []);
            filasPorEst.get(row.estudiante_id).push(row);
        }
        for (const [eId, filas] of filasPorEst) {
            aprobadasPorEst.set(eId, evaluarHistorialAsignaturas(filas).aprobadasIds);
        }
        for (const row of exRes.rows) {
            if (!existentesPorEst.has(row.estudiante_id)) existentesPorEst.set(row.estudiante_id, new Map());
            existentesPorEst.get(row.estudiante_id).set(row.asignatura_id, row);
        }
    }

    let nuevas = 0;
    let reactivadas = 0;
    let yaInscritas = 0;
    let aprobadasOmitidas = 0;
    const planes = [];

    for (const est of elegibles) {
        const aprobadas = aprobadasPorEst.get(est.id) || new Set();
        const exMap = existentesPorEst.get(est.id) || new Map();
        const aInsertar = [];
        const aReactivar = [];

        for (const asig of materiasValidas) {
            const ex = exMap.get(asig.id);
            if (ex && ex.estado === 'activa') {
                yaInscritas++;
                continue;
            }
            if (omitirAprobadas && aprobadas.has(asig.id)) {
                aprobadasOmitidas++;
                continue;
            }
            if (ex && ex.estado === 'retirada') {
                aReactivar.push({ matriculaId: ex.id, asignatura: asig });
                reactivadas++;
            } else {
                aInsertar.push(asig);
                nuevas++;
            }
        }
        planes.push({ estudiante: est, aInsertar, aReactivar });
    }

    return {
        periodo,
        programaId,
        programaNombre,
        actualizarPrograma,
        materiasValidas,
        materiasInvalidas,
        detalleExcluidos,
        planes,
        resumen: {
            totalSolicitados: estudianteIds.length,
            elegibles: elegibles.length,
            nuevas,
            reactivadas,
            yaInscritas,
            aprobadasOmitidas,
            invalidas: materiasInvalidas.length,
            excluidosPorEstado: detalleExcluidos.length
        }
    };
}

// Dry-run de matrícula masiva: simula conteos exactos sin modificar la base de datos
app.post('/api/admin/matriculas/masiva/previsualizar', auth, rol('Administrador'), async (req, res) => {
    const plan = await planificarMasiva(req.body);
    res.json({
        success: true,
        dryRun: true,
        topeLote: MAX_ESTUDIANTES_MASIVA,
        periodo: plan.periodo,
        programa: plan.programaNombre,
        materiasValidas: plan.materiasValidas.map((m) => ({ id: m.id, nombre: m.nombre })),
        materiasInvalidas: plan.materiasInvalidas,
        detalleExcluidos: plan.detalleExcluidos,
        resumen: plan.resumen
    });
});

// Matrícula masiva: transacción por estudiante (éxito parcial seguro) + idempotencia contra doble clic
app.post('/api/admin/matriculas/masiva', auth, rol('Administrador'), async (req, res) => {
    const idemKey = String(req.get('idempotency-key') || req.body?.idempotency_key || '').trim();
    if (idemKey.length > 120) {
        return res.status(400).json({ success: false, message: 'Idempotency-Key demasiado largo (máximo 120 caracteres)' });
    }
    const payloadHash = crypto.createHash('sha256').update(JSON.stringify(req.body || {})).digest('hex');
    const cacheKey = idemKey ? `${req.user.id}:${idemKey}` : null;

    if (cacheKey) {
        const ahora = Date.now();
        for (const [k, v] of idempotenciaMasiva) {
            if (ahora - v.ts > 60000) idempotenciaMasiva.delete(k);
        }
        const cached = idempotenciaMasiva.get(cacheKey);
        if (cached) {
            if (cached.payloadHash !== payloadHash) {
                return res.status(409).json({ success: false, message: 'Esta clave de idempotencia ya fue usada con otros parámetros.' });
            }
            res.setHeader('Idempotent-Replayed', 'true');
            return res.status(cached.status).json(cached.body);
        }
        if (enVueloMasiva.has(cacheKey)) {
            const enCurso = await enVueloMasiva.get(cacheKey);
            res.setHeader('Idempotent-Replayed', 'true');
            return res.status(enCurso.status).json(enCurso.body);
        }
    }

    const ejecutar = async () => {
        const plan = await planificarMasiva(req.body);
        if (!plan.planes.length) {
            throw httpError(400, 'Ninguno de los estudiantes seleccionados está activo (excluidos por cuenta inactiva, retiro o graduación).');
        }

        let nuevas = 0;
        let reactivadas = 0;
        let procesados = 0;
        const fallidos = [];

        for (const item of plan.planes) {
            const { estudiante, aInsertar, aReactivar } = item;
            try {
                await conTransaccion(async (cli) => {
                    if ((plan.actualizarPrograma || !estudiante.programa_id) && estudiante.programa_id !== plan.programaId) {
                        await cli.query('UPDATE usuarios SET programa_id = $2 WHERE id = $1', [estudiante.id, plan.programaId]);
                        await registrarAuditoria(cli, {
                            usuarioId: req.user.id,
                            accion: 'cambio_programa',
                            estudianteId: estudiante.id,
                            periodo: plan.periodo,
                            snapshot: { programa_anterior: estudiante.programa_id, programa_nuevo: plan.programaId, masiva: true }
                        });
                    }
                    for (const asig of aInsertar) {
                        const ins = await cli.query(
                            `INSERT INTO matriculas (estudiante_id, asignatura_id, periodo, estado)
                             VALUES ($1, $2, $3, 'activa')
                             ON CONFLICT (estudiante_id, asignatura_id, periodo) DO UPDATE
                             SET estado = 'activa', fecha_retiro = NULL, motivo_retiro = NULL
                             RETURNING id`,
                            [estudiante.id, asig.id, plan.periodo]
                        );
                        await registrarAuditoria(cli, {
                            usuarioId: req.user.id,
                            accion: 'matriculada',
                            matriculaId: ins.rows[0].id,
                            estudianteId: estudiante.id,
                            asignaturaId: asig.id,
                            periodo: plan.periodo,
                            snapshot: { asignatura: asig.nombre, masiva: true }
                        });
                        nuevas++;
                    }
                    for (const ret of aReactivar) {
                        await cli.query(
                            `UPDATE matriculas SET estado = 'activa', fecha_retiro = NULL, motivo_retiro = NULL WHERE id = $1`,
                            [ret.matriculaId]
                        );
                        const [nRes, aRes] = await Promise.all([
                            cli.query('SELECT COUNT(*)::int AS total FROM calificaciones WHERE matricula_id = $1', [ret.matriculaId]),
                            cli.query('SELECT COUNT(*)::int AS total FROM asistencias WHERE matricula_id = $1', [ret.matriculaId])
                        ]);
                        await registrarAuditoria(cli, {
                            usuarioId: req.user.id,
                            accion: 'reactivada',
                            matriculaId: ret.matriculaId,
                            estudianteId: estudiante.id,
                            asignaturaId: ret.asignatura.id,
                            periodo: plan.periodo,
                            snapshot: {
                                asignatura: ret.asignatura.nombre,
                                masiva: true,
                                notas_conservadas: nRes.rows[0].total,
                                asistencias_conservadas: aRes.rows[0].total
                            }
                        });
                        reactivadas++;
                    }
                });
                procesados++;
            } catch (e) {
                fallidos.push({
                    estudiante_id: estudiante.id,
                    nombre: estudiante.nombre_completo,
                    error: e.message || 'Error al procesar estudiante'
                });
            }
        }

        const resumen = {
            estudiantesProcesados: procesados,
            nuevas,
            reactivadas,
            yaInscritas: plan.resumen.yaInscritas,
            aprobadasOmitidas: plan.resumen.aprobadasOmitidas,
            invalidas: plan.resumen.invalidas,
            excluidosPorEstado: plan.resumen.excluidosPorEstado,
            fallidos: fallidos.length
        };
        const detalles = [
            `${nuevas} matrícula(s) nueva(s) y ${reactivadas} reactivada(s) para ${procesados} estudiante(s) en ${plan.periodo}`,
            resumen.yaInscritas > 0 && `${resumen.yaInscritas} ya inscrita(s)`,
            resumen.aprobadasOmitidas > 0 && `${resumen.aprobadasOmitidas} aprobada(s) omitida(s)`,
            resumen.invalidas > 0 && `${resumen.invalidas} materia(s) inválida(s) omitida(s)`,
            resumen.excluidosPorEstado > 0 && `${resumen.excluidosPorEstado} excluido(s) por estado`,
            fallidos.length > 0 && `${fallidos.length} estudiante(s) con error`
        ].filter(Boolean);

        return {
            status: 201,
            body: {
                success: true,
                topeLote: MAX_ESTUDIANTES_MASIVA,
                resumen,
                fallidos,
                message: detalles.join(' · ') + '.'
            }
        };
    };

    const promesa = ejecutar();
    if (cacheKey) enVueloMasiva.set(cacheKey, promesa);
    try {
        const resultado = await promesa;
        if (cacheKey) idempotenciaMasiva.set(cacheKey, { ts: Date.now(), payloadHash, ...resultado });
        res.status(resultado.status).json(resultado.body);
    } finally {
        if (cacheKey) enVueloMasiva.delete(cacheKey);
    }
});

// Retirar o eliminar una matrícula con motivo obligatorio (conserva notas/asistencias mediante retiro lógico)
app.post('/api/admin/matriculas/:id/retirar', auth, rol('Administrador'), async (req, res) => {
    const id = parseInt(req.params.id, 10) || 0;
    const motivo = String(req.body?.motivo ?? '').trim().replace(/\s+/g, ' ');
    if (motivo.length < 3 || motivo.length > 200) {
        return res.status(400).json({ success: false, message: 'El motivo de retiro es obligatorio (entre 3 y 200 caracteres).' });
    }
    await asegurarAsistencias();

    const resultado = await conTransaccion(async (cli) => {
        const matRes = await cli.query(
            `SELECT m.id, m.estudiante_id, m.asignatura_id, m.periodo, m.estado,
                    a.nombre AS asignatura, u.nombre_completo AS estudiante
             FROM matriculas m
             JOIN asignaturas a ON a.id = m.asignatura_id
             JOIN usuarios u ON u.id = m.estudiante_id
             WHERE m.id = $1 FOR UPDATE OF m`,
            [id]
        );
        if (!matRes.rows.length) throw httpError(404, 'Matrícula no encontrada');
        const mat = matRes.rows[0];
        if (mat.estado === 'retirada') {
            throw httpError(409, `La matrícula de ${mat.asignatura} ya se encuentra retirada.`);
        }
        await verificarPeriodoAbierto(cli, mat.periodo);

        const delRes = await cli.query(
            `DELETE FROM matriculas m
             WHERE m.id = $1
               AND NOT EXISTS (SELECT 1 FROM calificaciones c WHERE c.matricula_id = m.id)
               AND NOT EXISTS (SELECT 1 FROM asistencias a WHERE a.matricula_id = m.id)
             RETURNING m.id`,
            [id]
        );
        if (delRes.rowCount === 1) {
            await registrarAuditoria(cli, {
                usuarioId: req.user.id,
                accion: 'eliminada',
                matriculaId: null,
                estudianteId: mat.estudiante_id,
                asignaturaId: mat.asignatura_id,
                periodo: mat.periodo,
                motivo,
                snapshot: { matricula_id: mat.id, asignatura: mat.asignatura, estudiante: mat.estudiante, notas: 0, asistencias: 0 }
            });
            return {
                accion: 'eliminada',
                notas: 0,
                asistencias: 0,
                message: `Matrícula de ${mat.asignatura} (${mat.periodo}) eliminada para ${mat.estudiante} (sin notas ni asistencias).`
            };
        }

        const [notasRes, asisRes] = await Promise.all([
            cli.query('SELECT COUNT(*)::int AS total FROM calificaciones WHERE matricula_id = $1', [id]),
            cli.query('SELECT COUNT(*)::int AS total FROM asistencias WHERE matricula_id = $1', [id])
        ]);
        const notas = notasRes.rows[0].total;
        const asistencias = asisRes.rows[0].total;

        await cli.query(
            `UPDATE matriculas SET estado = 'retirada', fecha_retiro = NOW(), motivo_retiro = $2 WHERE id = $1`,
            [id, motivo]
        );
        await registrarAuditoria(cli, {
            usuarioId: req.user.id,
            accion: 'retirada',
            matriculaId: id,
            estudianteId: mat.estudiante_id,
            asignaturaId: mat.asignatura_id,
            periodo: mat.periodo,
            motivo,
            snapshot: { asignatura: mat.asignatura, estudiante: mat.estudiante, notas, asistencias }
        });
        return {
            accion: 'retirada',
            notas,
            asistencias,
            message: `Matrícula de ${mat.asignatura} (${mat.periodo}) marcada como retirada para ${mat.estudiante} (se conservan ${notas} nota(s) y ${asistencias} asistencia(s)).`
        };
    });

    res.json({ success: true, ...resultado });
});

// ---------- Administración: cartera de matrículas y vigencia de cuentas ----------
// Solo Administrador consulta cartera, controla vigencia de cuentas y registra abonos en caja.

// Cartera: UNA consulta. Cada estudiante tiene cobros (un módulo por mes). Solo cuentan los módulos ya exigibles
// (su mes empezó); saldo, días, estado de pago y alerta se calculan aquí (no se guardan).
// Los KPIs, gráficas y filtros se arman en el navegador desde estas filas.
app.get('/api/gerente/cartera', auth, rol('Administrador'), async (req, res) => {
    const periodo = periodoActual();
    const r = await db.query(
        `WITH hoy AS (SELECT ${HOY_SQL} AS d),
         nota_matricula AS (
             SELECT m.estudiante_id, m.id,
                    SUM(c.nota * CASE c.corte WHEN 3 THEN 0.4 ELSE 0.3 END) / NULLIF(SUM(CASE c.corte WHEN 3 THEN 0.4 ELSE 0.3 END), 0) AS promedio,
                    MAX(c.nota) FILTER (WHERE c.corte = 1) AS c1,
                    MAX(c.nota) FILTER (WHERE c.corte = 2) AS c2,
                    MAX(c.nota) FILTER (WHERE c.corte = 3) AS c3
             FROM matriculas m JOIN calificaciones c ON c.matricula_id = m.id
             WHERE m.periodo = $1 AND m.estado = 'activa'
             GROUP BY m.estudiante_id, m.id
         ),
         notas_est AS (
             SELECT estudiante_id, ROUND(AVG(promedio), 2) AS promedio,
                    ROUND(AVG(c1), 2) AS c1, ROUND(AVG(c2), 2) AS c2, ROUND(AVG(c3), 2) AS c3
             FROM nota_matricula GROUP BY estudiante_id
         ),
         cobros AS (
             SELECT cm.estudiante_id, cm.valor_total, cm.fecha_limite_pago,
                    cm.valor_total - COALESCE((SELECT SUM(a.monto) FROM abonos_matricula a WHERE a.cartera_id = cm.id), 0) AS saldo
             FROM cartera_matriculas cm WHERE cm.desde <= (SELECT d FROM hoy)
         ),
         cartera AS (
             SELECT estudiante_id, SUM(valor_total) AS valor_total, SUM(valor_total - saldo) AS pagado, SUM(saldo) AS saldo,
                    COALESCE(MIN(fecha_limite_pago) FILTER (WHERE saldo > 0), MAX(fecha_limite_pago)) AS fecha_limite_pago
             FROM cobros GROUP BY estudiante_id
         )
         SELECT u.id, u.nombre_completo AS nombre, u.tipo_documento, u.documento, u.telefono, u.municipio, u.jornada,
                u.estado_academico, pr.nombre AS programa, pr.tipo AS programa_tipo,
                (ca.estudiante_id IS NOT NULL) AS tiene_cobros, ca.valor_total, ca.pagado, ca.saldo,
                ca.fecha_limite_pago::text AS fecha_limite_pago, ca.fecha_limite_pago - (SELECT d FROM hoy) AS dias,
                CASE WHEN ca.estudiante_id IS NULL THEN NULL
                     WHEN ca.saldo <= 0 THEN 'PAZ_Y_SALVO'
                     WHEN ca.fecha_limite_pago < (SELECT d FROM hoy) THEN 'PLAZO_VENCIDO'
                     WHEN ca.fecha_limite_pago - (SELECT d FROM hoy) <= 7 THEN 'POR_VENCER'
                     ELSE 'ABONO_PARCIAL' END AS estado_pago,
                n.promedio, n.c1, n.c2, n.c3,
                (COALESCE(n.promedio < $2, FALSE) OR (ca.saldo > 0 AND ca.fecha_limite_pago < (SELECT d FROM hoy))) AS alerta
         FROM usuarios u
         JOIN roles r ON r.id = u.rol_id AND r.nombre = 'Estudiante'
         LEFT JOIN programas pr ON pr.id = u.programa_id
         LEFT JOIN cartera ca ON ca.estudiante_id = u.id
         LEFT JOIN notas_est n ON n.estudiante_id = u.id
         ORDER BY u.nombre_completo`,
        [periodo, NOTA_MINIMA]
    );
    const n = (v) => (v === null ? null : Number(v));
    res.json({
        success: true, periodo, notaMinima: NOTA_MINIMA,
        filas: r.rows.map((f) => ({ ...f, valor_total: n(f.valor_total), pagado: n(f.pagado), saldo: n(f.saldo), promedio: n(f.promedio), c1: n(f.c1), c2: n(f.c2), c3: n(f.c3) }))
    });
});

// Módulos (cobros) de un estudiante con lo pagado y el saldo de cada uno, y sus pagos de matrícula
async function estadoMatricula(estudianteId) {
    const cobros = (await db.query(
        `SELECT cm.id, cm.concepto, cm.periodo, cm.valor_total, cm.fecha_limite_pago::text AS fecha_limite_pago, cm.desde::text AS desde,
                cm.valor_total - COALESCE(SUM(a.monto), 0) AS saldo,
                cm.desde <= ${HOY_SQL} AS exigible, cm.fecha_limite_pago - ${HOY_SQL} AS dias
         FROM cartera_matriculas cm LEFT JOIN abonos_matricula a ON a.cartera_id = cm.id
         WHERE cm.estudiante_id = $1 GROUP BY cm.id ORDER BY cm.fecha_limite_pago, cm.id`, [estudianteId]
    )).rows.map((c) => ({ ...c, valor_total: Number(c.valor_total), saldo: Number(c.saldo) }));
    const pagos = (await db.query(
        `SELECT t.id, t.monto, t.medio, t.estado, t.nota, t.created_at, t.datos_epayco->>'x_ref_payco' AS ref_epayco,
                u.nombre_completo AS registrado_por,
                COALESCE(
                    (SELECT string_agg(cm.concepto, ', ' ORDER BY cm.fecha_limite_pago) FROM abonos_matricula a
                       JOIN cartera_matriculas cm ON cm.id = a.cartera_id WHERE a.transaccion_id = t.id),
                    (SELECT string_agg(x->>'concepto', ', ') FROM jsonb_array_elements(COALESCE(t.detalle_anulado, '[]'::jsonb)) x)
                ) AS aplicado_a
         FROM transacciones t LEFT JOIN usuarios u ON u.id = t.registrado_por
         WHERE t.usuario_id = $1 AND t.tipo = 'MATRICULA' AND t.estado IN ('ACCEPTED', 'ANULADO')
         ORDER BY t.created_at DESC, t.id DESC`, [estudianteId]
    )).rows.map((p) => ({ ...p, monto: Number(p.monto) }));
    const pendientes = cobros.filter((c) => c.saldo > 0);
    const saldoTotal = pendientes.reduce((s, c) => s + c.saldo, 0);
    const saldoExigible = pendientes.filter((c) => c.exigible).reduce((s, c) => s + c.saldo, 0);
    // Opciones de pago: siempre las calcula el servidor (el navegador nunca decide cuánto se cobra)
    const opciones = saldoTotal > 0 ? {
        cuota: Math.min(CUOTA_MINIMA, saldoTotal),
        modulo: pendientes[0].saldo,
        total: saldoTotal
    } : null;
    return { cobros, pagos, saldoTotal, saldoExigible, proximo: pendientes[0] || null, opciones, precioModulo: PRECIO_MODULO, cuotaMinima: CUOTA_MINIMA };
}

// Reparte un pago entre los módulos pendientes, del más antiguo al más nuevo. cli debe estar dentro de una transacción.
async function repartirPago(cli, estudianteId, transaccionId, monto) {
    const cobros = (await cli.query(
        `SELECT cm.id, cm.valor_total - COALESCE((SELECT SUM(a.monto) FROM abonos_matricula a WHERE a.cartera_id = cm.id), 0) AS saldo
         FROM cartera_matriculas cm WHERE cm.estudiante_id = $1 ORDER BY cm.fecha_limite_pago, cm.id FOR UPDATE`, [estudianteId]
    )).rows;
    let resto = Math.round(Number(monto) * 100) / 100;
    for (const c of cobros) {
        const parte = Math.min(resto, Number(c.saldo));
        if (parte <= 0) continue;
        await cli.query('INSERT INTO abonos_matricula (cartera_id, monto, transaccion_id) VALUES ($1, $2, $3)', [c.id, parte, transaccionId]);
        resto = Math.round((resto - parte) * 100) / 100;
        if (resto <= 0) break;
    }
    if (resto > 0) console.warn(`[Pagos] La transacción ${transaccionId} dejó un saldo a favor de ${resto}`);
    return resto;
}

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
// Admin: generar los módulos (un cobro por mes) de un estudiante
app.post('/api/estudiantes/:id/modulos', auth, rol('Administrador'), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Estudiante inválido');
    const b = req.body || {};
    const cantidad = parseInt(b.modulos, 10);
    const valor = Number(b.valor ?? PRECIO_MODULO);
    const dia = parseInt(b.dia_pago ?? 15, 10);
    const desde = String(b.desde || '');
    if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 24) throw httpError(400, 'Indica cuántos módulos (1 a 24)');
    if (!Number.isFinite(valor) || valor <= 0 || valor > 10000000) throw httpError(400, 'El valor del módulo no es válido');
    if (!Number.isInteger(dia) || dia < 1 || dia > 28) throw httpError(400, 'El día de pago debe estar entre 1 y 28');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(desde)) throw httpError(400, 'Elige el mes del primer módulo');
    const est = await db.query(
        `SELECT u.programa_id, u.estado_cuenta, u.estado_academico, p.unidad
         FROM usuarios u JOIN roles r ON r.id = u.rol_id LEFT JOIN programas p ON p.id = u.programa_id
         WHERE u.id = $1 AND r.nombre = 'Estudiante'`, [id]);
    if (!est.rowCount) throw httpError(400, 'Ese usuario no es un estudiante');
    const uEst = est.rows[0];
    if (uEst.estado_cuenta !== 'ACTIVO' || uEst.estado_academico !== 'ACTIVO') {
        throw httpError(409, `No se pueden crear módulos: el estudiante tiene estado ${uEst.estado_academico} y cuenta ${uEst.estado_cuenta}`);
    }
    // Programa por meses: "Mes 3: Visagismo – cejas" (desde_modulo = en qué módulo va el estudiante)
    const porMes = uEst.unidad === 'mes';
    const mallaMes = porMes ? new Map((await db.query(
        `SELECT pa.nivel, a.nombre FROM programa_asignaturas pa JOIN asignaturas a ON a.id = pa.asignatura_id WHERE pa.programa_id = $1`,
        [uEst.programa_id])).rows.map((x) => [x.nivel, x.nombre])) : null;
    let desdeModulo = parseInt(b.desde_modulo, 10);
    if (!Number.isInteger(desdeModulo) || desdeModulo < 1) {
        const prevRows = (await db.query(
            'SELECT concepto FROM cartera_matriculas WHERE estudiante_id = $1',
            [id]
        )).rows;
        let maxMes = 0;
        for (const row of prevRows) {
            const mNum = String(row.concepto || '').match(/^Mes\s+(\d+):/i);
            if (mNum) maxMes = Math.max(maxMes, parseInt(mNum[1], 10));
        }
        desdeModulo = Math.max(maxMes, prevRows.length) + 1;
    }
    const creados = await conTransaccion(async (cli) => {
        let count = 0;
        let [y, m] = desde.split('-').map(Number);
        for (let k = 0; k < cantidad; k++) {
            const ini = `${y}-${String(m).padStart(2, '0')}-01`;
            const concepto = (porMes && mallaMes.has(desdeModulo + k)
                ? `Mes ${desdeModulo + k}: ${mallaMes.get(desdeModulo + k)}`
                : `Módulo ${MESES[m - 1]} ${y}`).slice(0, 80);
            const r = await cli.query(
                `INSERT INTO cartera_matriculas (estudiante_id, periodo, concepto, valor_total, desde, fecha_limite_pago)
                 VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (estudiante_id, periodo, concepto) DO NOTHING`,
                [id, `${y}-${m <= 6 ? 'A' : 'B'}`,
                 concepto,
                 valor, ini, `${y}-${String(m).padStart(2, '0')}-${String(dia).padStart(2, '0')}`]
            );
            count += r.rowCount;
            if (++m > 12) { m = 1; y++; }
        }
        return count;
    });
    res.json({ success: true, message: creados ? `${creados} módulo${creados === 1 ? '' : 's'} creado${creados === 1 ? '' : 's'}` : 'Esos módulos ya existían' });
});

// Admin: editar valor o fecha límite de un módulo solo si tiene $0 abonado
app.patch('/api/modulos/:id', auth, rol('Administrador'), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Módulo inválido');
    const b = req.body || {};
    const tieneValor = b.valor !== undefined || b.valor_total !== undefined;
    const tieneFecha = b.fecha_limite_pago !== undefined;
    if (!tieneValor && !tieneFecha) throw httpError(400, 'Indica el nuevo valor o fecha límite');

    let nuevoValor = null;
    if (tieneValor) {
        nuevoValor = Number(b.valor ?? b.valor_total);
        if (!Number.isFinite(nuevoValor) || nuevoValor <= 0 || nuevoValor > 10000000) {
            throw httpError(400, 'El valor del módulo no es válido');
        }
    }
    let nuevaFecha = null;
    if (tieneFecha) {
        nuevaFecha = String(b.fecha_limite_pago || '').trim();
        if (!fechaValida(nuevaFecha)) throw httpError(400, 'Fecha límite inválida (usa YYYY-MM-DD)');
    }

    let modulo;
    try {
        modulo = await conTransaccion(async (cli) => {
            const mod = (await cli.query('SELECT id, concepto FROM cartera_matriculas WHERE id = $1 FOR UPDATE', [id])).rows[0];
            if (!mod) throw httpError(404, 'Módulo no encontrado');
            const abonado = Number((await cli.query('SELECT COALESCE(SUM(monto), 0) AS abonado FROM abonos_matricula WHERE cartera_id = $1', [id])).rows[0].abonado);
            if (abonado > 0) throw httpError(409, 'No se puede editar un módulo que ya tiene abonos registrados');
            const upd = await cli.query(
                `UPDATE cartera_matriculas
                 SET valor_total = COALESCE($2, valor_total),
                     fecha_limite_pago = COALESCE($3::date, fecha_limite_pago)
                 WHERE id = $1
                 RETURNING id, concepto, valor_total, fecha_limite_pago::text AS fecha_limite_pago`,
                [id, nuevoValor, nuevaFecha]
            );
            return upd.rows[0];
        });
    } catch (e) {
        if (e.code === '23503') throw httpError(409, 'No se puede modificar un módulo con registros asociados');
        throw e;
    }
    res.json({ success: true, message: 'Módulo actualizado', modulo: { ...modulo, valor_total: Number(modulo.valor_total) } });
});

// Admin: eliminar un módulo solo si tiene $0 abonado
app.delete('/api/modulos/:id', auth, rol('Administrador'), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Módulo inválido');
    let concepto;
    try {
        concepto = await conTransaccion(async (cli) => {
            const mod = (await cli.query('SELECT id, concepto FROM cartera_matriculas WHERE id = $1 FOR UPDATE', [id])).rows[0];
            if (!mod) throw httpError(404, 'Módulo no encontrado');
            const abonado = Number((await cli.query('SELECT COALESCE(SUM(monto), 0) AS abonado FROM abonos_matricula WHERE cartera_id = $1', [id])).rows[0].abonado);
            if (abonado > 0) throw httpError(409, 'No se puede eliminar un módulo que ya tiene abonos registrados');
            await cli.query('DELETE FROM cartera_matriculas WHERE id = $1', [id]);
            return mod.concepto;
        });
    } catch (e) {
        if (e.code === '23503') throw httpError(409, 'No se puede eliminar un módulo con registros asociados');
        throw e;
    }
    res.json({ success: true, message: `Módulo "${concepto}" eliminado` });
});

// Estado de matrícula de un estudiante (Administrador)
app.get('/api/estudiantes/:id/matricula', auth, rol('Administrador'), async (req, res) => {
    res.json({ success: true, ...(await estadoMatricula(parseInt(req.params.id, 10) || 0)) });
});

// Historial completo de pagos por persona (matrículas + certificados, todos los estados)
app.get('/api/gerente/personas/:id/pagos', auth, rol('Administrador'), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Persona inválida');

    const pr = await db.query(
        `SELECT u.id, u.nombre_completo AS nombre, u.username, u.tipo_documento, u.documento,
                u.telefono, u.municipio, u.jornada, u.estado_academico, u.estado_cuenta,
                u.fecha_vencimiento_acceso::text AS fecha_vencimiento_acceso,
                r.nombre AS rol, p.nombre AS programa, p.tipo AS programa_tipo
         FROM usuarios u
         JOIN roles r ON r.id = u.rol_id
         LEFT JOIN programas p ON p.id = u.programa_id
         WHERE u.id = $1`,
        [id]
    );
    if (!pr.rowCount) throw httpError(404, 'Persona no encontrada');

    const [mat, txRes] = await Promise.all([
        estadoMatricula(id),
        db.query(
            `SELECT t.id, t.referencia_pago, t.monto, t.moneda, t.tipo, t.medio, t.estado, t.nota,
                    t.created_at, t.updated_at,
                    COALESCE(t.datos_epayco->>'x_ref_payco', t.ref_epayco) AS ref_epayco,
                    t.datos_epayco->>'x_bank_name' AS banco,
                    t.datos_epayco->>'x_franchise' AS franquicia,
                    u.nombre_completo AS registrado_por,
                    cert.codigo_verificacion AS certificado_codigo,
                    COALESCE(
                        (SELECT string_agg(cm.concepto, ', ' ORDER BY cm.fecha_limite_pago, cm.id)
                         FROM abonos_matricula a
                         JOIN cartera_matriculas cm ON cm.id = a.cartera_id
                         WHERE a.transaccion_id = t.id),
                        (SELECT string_agg(x->>'concepto', ', ')
                         FROM jsonb_array_elements(COALESCE(t.detalle_anulado, '[]'::jsonb)) x)
                    ) AS aplicado_a
             FROM transacciones t
             LEFT JOIN usuarios u ON u.id = t.registrado_por
             LEFT JOIN certificados cert ON cert.transaccion_id = t.id
             WHERE t.usuario_id = $1
             ORDER BY t.created_at DESC, t.id DESC`,
            [id]
        )
    ]);

    const pagos = txRes.rows.map((p) => ({ ...p, monto: Number(p.monto) }));
    const aprobados = pagos.filter((p) => p.estado === 'ACCEPTED');
    const sumar = (xs) => xs.reduce((s, p) => s + p.monto, 0);
    const matAprobados = aprobados.filter((p) => p.tipo === 'MATRICULA');
    const totalMatriculas = sumar(matAprobados);
    const certsAprobados = aprobados.filter((p) => p.tipo === 'CERTIFICADO');
    const totalCertificadosHistorico = sumar(certsAprobados);

    res.json({
        success: true,
        persona: pr.rows[0],
        resumen: {
            totalPagado: totalMatriculas,
            totalMatriculas,
            totalCertificadosHistorico,
            cantidadCertificadosHistorico: certsAprobados.length,
            cantidadAprobados: matAprobados.length,
            cantidadAnulados: pagos.filter((p) => p.estado === 'ANULADO').length,
            ultimoPago: matAprobados[0] ? { fecha: matAprobados[0].created_at, monto: matAprobados[0].monto, tipo: matAprobados[0].tipo } : null
        },
        cobros: mat.cobros,
        saldoTotal: mat.saldoTotal,
        saldoExigible: mat.saldoExigible,
        proximo: mat.proximo,
        pagos
    });
});

// Admin: registrar un pago recibido en secretaría (efectivo, transferencia...). Se reparte entre módulos.
const MEDIOS_CAJA = ['Efectivo', 'Transferencia', 'Nequi', 'Consignación'];
app.post('/api/estudiantes/:id/pagos', auth, rol('Administrador'), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Estudiante inválido');
    const idemKey = String(req.get('idempotency-key') || '').trim() || null;
    if (idemKey && idemKey.length > 100) throw httpError(400, 'Idempotency-Key demasiado largo (máximo 100 caracteres)');
    const b = req.body || {};
    const monto = Math.round(Number(b.monto) * 100) / 100;
    const medio = String(b.medio || '');
    const nota = String(b.nota || '').trim().slice(0, 120) || null;
    if (!Number.isFinite(monto) || monto <= 0) throw httpError(400, 'El pago debe ser mayor que 0');
    if (!MEDIOS_CAJA.includes(medio)) throw httpError(400, 'Elige el medio de pago');
    let saldo, recibo, duplicado;
    try {
        ({ saldo, recibo, duplicado } = await conTransaccion(async (cli) => {
            if (idemKey) {
                const previa = (await cli.query(`SELECT id, usuario_id FROM transacciones WHERE idempotency_key = $1`, [idemKey])).rows[0];
                if (previa) {
                    if (previa.usuario_id !== id) throw httpError(409, 'Esta clave de idempotencia ya fue usada para otro estudiante');
                    return { saldo: null, recibo: previa.id, duplicado: true };
                }
            }
            const cobros = (await cli.query(
                `SELECT cm.id,
                        cm.valor_total - COALESCE((SELECT SUM(a.monto) FROM abonos_matricula a WHERE a.cartera_id = cm.id), 0) AS saldo
                 FROM cartera_matriculas cm
                 WHERE cm.estudiante_id = $1
                 ORDER BY cm.fecha_limite_pago, cm.id
                 FOR UPDATE`,
                [id]
            )).rows;
            const s = Math.round(cobros.reduce((acc, c) => acc + Math.max(0, Number(c.saldo)), 0) * 100) / 100;
            if (s <= 0) throw httpError(400, 'Este estudiante no tiene módulos pendientes');
            if (monto > s) throw httpError(400, `El pago supera lo que debe (${s.toLocaleString('es-CO')})`);
            const t = await cli.query(
                `INSERT INTO transacciones (referencia_pago, usuario_id, monto, moneda, estado, tipo, medio, registrado_por, nota, idempotency_key)
                 VALUES ($1, $2, $3, 'COP', 'ACCEPTED', 'MATRICULA', $4, $5, $6, $7) RETURNING id`,
                [`CAJA-${Date.now()}-${id}-${crypto.randomBytes(2).toString('hex')}`, id, monto, medio, req.user.id, nota, idemKey]
            );
            await repartirPago(cli, id, t.rows[0].id, monto);
            return { saldo: s, recibo: t.rows[0].id, duplicado: false };
        }));
    } catch (e) {
        if (e.code === '23505' && idemKey) {
            const previa = (await db.query(`SELECT id, usuario_id FROM transacciones WHERE idempotency_key = $1`, [idemKey])).rows[0];
            if (previa) {
                if (previa.usuario_id !== id) throw httpError(409, 'Esta clave de idempotencia ya fue usada para otro estudiante');
                res.setHeader('Idempotent-Replayed', 'true');
                return res.json({ success: true, message: 'Pago ya registrado (idempotente)', recibo: previa.id, idempotent: true });
            }
        }
        throw e;
    }
    if (duplicado) {
        res.setHeader('Idempotent-Replayed', 'true');
        return res.json({ success: true, message: 'Pago ya registrado (idempotente)', recibo, idempotent: true });
    }
    res.json({ success: true, message: monto === saldo ? 'Pago registrado: queda a Paz y Salvo' : 'Pago registrado', recibo });
});

// Solo el Administrador anula un pago de secretaría mal registrado. Los pagos en línea (ePayco) no se anulan aquí.
app.delete('/api/pagos/:id', auth, rol('Administrador'), async (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, 'Pago inválido');
    const motivo = String(req.body?.motivo ?? '').trim().replace(/\s+/g, ' ');
    if (motivo.length < 3 || motivo.length > 300) {
        throw httpError(400, 'El motivo de anulación es obligatorio (entre 3 y 300 caracteres)');
    }
    const { certificadoRevocado } = await conTransaccion(async (cli) => {
        const t = (await cli.query(`SELECT id, usuario_id, medio, estado, tipo FROM transacciones WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!t || t.tipo !== 'MATRICULA') throw httpError(404, 'No se encontró ese pago');
        if (t.estado === 'ANULADO') throw httpError(409, 'Este pago ya fue anulado previamente');
        if (t.estado !== 'ACCEPTED') throw httpError(404, 'No se encontró ese pago');
        if (t.medio === 'ePayco') throw httpError(400, 'Los pagos en línea no se anulan desde el portal');

        const detalleRes = await cli.query(
            `SELECT cm.concepto, a.monto
             FROM abonos_matricula a
             JOIN cartera_matriculas cm ON cm.id = a.cartera_id
             WHERE a.transaccion_id = $1
             ORDER BY cm.fecha_limite_pago, cm.id`,
            [id]
        );
        const detalleJson = JSON.stringify(detalleRes.rows.map((r) => ({ concepto: r.concepto, monto: Number(r.monto) })));

        await cli.query('DELETE FROM abonos_matricula WHERE transaccion_id = $1', [id]);
        await cli.query(
            `UPDATE transacciones
             SET estado = 'ANULADO', anulado_por = $2, motivo_anulacion = $3, detalle_anulado = $4::jsonb, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [id, req.user.id, motivo, detalleJson]
        );
        const revRes = await cli.query(
            `UPDATE certificados SET activo = FALSE WHERE usuario_id = $1 AND activo = TRUE RETURNING id`,
            [t.usuario_id]
        );
        return { certificadoRevocado: revRes.rowCount > 0 };
    });
    console.log(`[Pagos] ${req.user.username} anuló el pago ${id} (certificado_revocado=${certificadoRevocado})`);
    res.json({
        success: true,
        certificado_revocado: certificadoRevocado,
        message: certificadoRevocado
            ? 'Pago anulado. El certificado activo del estudiante fue revocado automáticamente.'
            : 'Pago anulado'
    });
});

// Estudiante: sus módulos, lo que debe y cuánto puede pagar
app.get('/api/matricula', auth, rol('Estudiante'), async (req, res) => {
    res.json({ success: true, ...(await estadoMatricula(req.user.id)) });
});

// Recibo de pago en PDF (se genera solo; sirve de comprobante). Lo ven el dueño y el Administrador.
app.get('/api/recibos/:id.pdf', auth, async (req, res) => {
    const t = (await db.query(
        `SELECT t.*, u.nombre_completo, u.tipo_documento, u.documento, pr.nombre AS programa, pr.tipo AS programa_tipo, rp.nombre_completo AS registrador
         FROM transacciones t JOIN usuarios u ON u.id = t.usuario_id LEFT JOIN programas pr ON pr.id = u.programa_id
         LEFT JOIN usuarios rp ON rp.id = t.registrado_por WHERE t.id = $1`, [parseInt(req.params.id, 10) || 0]
    )).rows[0];
    const puede = t && (t.usuario_id === req.user.id || req.user.rol === 'Administrador');
    if (!puede || !['ACCEPTED', 'ANULADO'].includes(t.estado)) throw httpError(404, 'Recibo no encontrado');
    const aplicadoRows = (await db.query(
        `SELECT cm.concepto, a.monto FROM abonos_matricula a JOIN cartera_matriculas cm ON cm.id = a.cartera_id
         WHERE a.transaccion_id = $1 ORDER BY cm.fecha_limite_pago`, [t.id]
    )).rows;
    const aplicado = aplicadoRows.length ? aplicadoRows : (Array.isArray(t.detalle_anulado) ? t.detalle_anulado : []);
    const e = t.datos_epayco || {};
    const peso = (v) => '$ ' + Math.round(Number(v)).toLocaleString('es-CO');
    const doc = new PDFDocument({ size: 'LETTER', margin: 60 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="recibo-cepdeco-${t.id}.pdf"`);
    doc.pipe(res);
    doc.fontSize(20).fillColor('#1d3a8a').text('CEPDECO', { align: 'center' });
    doc.fontSize(9).fillColor('#5f6a79').text(`${RAZON_SOCIAL} · NIT ${NIT}`, { align: 'center' });
    doc.moveDown(1.5);
    doc.fontSize(15).fillColor('#1b2330').text(`RECIBO DE PAGO N.° ${String(t.id).padStart(6, '0')}`, { align: 'center' });
    if (t.estado === 'ANULADO') doc.fontSize(12).fillColor('#a8473b').text('ANULADO', { align: 'center' });
    doc.moveDown(1);
    const fila = (k, v) => { doc.fontSize(10).fillColor('#5f6a79').text(k, 60, doc.y, { continued: true, width: 170 }).fillColor('#1b2330').text('  ' + v); };
    fila('Fecha', new Date(t.created_at).toLocaleString('es-CO', { timeZone: 'America/Bogota' }));
    fila('Estudiante', `${t.nombre_completo}${t.documento ? ` · ${t.tipo_documento || ''} ${t.documento}` : ''}`);
    if (t.programa) fila('Programa', nombrePrograma(t.programa, t.programa_tipo));
    fila('Concepto', t.tipo === 'CERTIFICADO' ? 'Expedición de certificado' : 'Pago de módulos');
    fila('Valor pagado', `${peso(t.monto)} COP`);
    fila('Medio de pago', t.medio);
    if (t.medio === 'ePayco') {
        fila('Referencia ePayco', e.x_ref_payco || t.ref_epayco || '-');
        if (e.x_transaction_id) fila('Transacción', e.x_transaction_id);
        if (e.x_approval_code) fila('Código de autorización', e.x_approval_code);
        if (e.x_bank_name || e.x_franchise) fila('Banco / franquicia', [e.x_bank_name, e.x_franchise].filter(Boolean).join(' · '));
        if (e.x_transaction_date) fila('Fecha en ePayco', e.x_transaction_date);
    } else {
        fila('Recibido por', t.registrador || '-');
        if (t.nota) fila('Nota', t.nota);
    }
    fila('Referencia interna', t.referencia_pago);
    if (t.estado === 'ANULADO' && t.motivo_anulacion) fila('Motivo anulación', t.motivo_anulacion);
    if (aplicado.length) {
        doc.moveDown(1).fontSize(11).fillColor('#1b2330').text('Aplicado a', 60);
        aplicado.forEach((a) => doc.fontSize(10).fillColor('#46505f').text(`• ${a.concepto}: ${peso(a.monto)}`, 70));
    }
    doc.moveDown(2).fontSize(8).fillColor('#5f6a79').text(
        t.medio === 'ePayco'
            ? 'Pago confirmado por la pasarela ePayco con la firma digital del comercio de CEPDECO. Este recibo no es una factura electrónica.'
            : 'Pago recibido en la Secretaría de CEPDECO y registrado en el portal. Este recibo no es una factura electrónica.', 60);
    if (MODO_DEMO) {
        doc.save().rotate(-35, { origin: [306, 396] }).fontSize(46).fillColor('#c53030').fillOpacity(0.15)
            .text('DOCUMENTO DE PRUEBA', 0, 360, { width: 612, align: 'center', lineBreak: false }).restore();
    }
    doc.end();
});

// Vigencia de cuentas: una consulta. "Por vencer" (<= 15 días) se calcula.
app.get('/api/gerente/cuentas', auth, rol('Administrador'), async (req, res) => {
    const r = await db.query(
        `SELECT u.id, u.nombre_completo AS nombre, u.tipo_documento, u.documento, r.nombre AS rol,
                COALESCE(pr.nombre, (SELECT string_agg(a.nombre, ', ' ORDER BY a.nombre) FROM asignaturas a WHERE a.docente_id = u.id)) AS detalle,
                (SELECT COUNT(*)::int FROM asignaturas a WHERE a.docente_id = u.id) AS asignaturas_count,
                u.estado_cuenta, u.fecha_vencimiento_acceso::text AS fecha_vencimiento_acceso, u.motivo_estado,
                u.fecha_vencimiento_acceso - ${HOY_SQL} AS dias,
                CASE WHEN u.estado_cuenta <> 'ACTIVO' OR u.fecha_vencimiento_acceso < ${HOY_SQL} THEN 'INACTIVO_RETIRADO'
                     WHEN u.fecha_vencimiento_acceso - ${HOY_SQL} <= 15 THEN 'POR_VENCER'
                     ELSE 'ACTIVO' END AS estado_vista
         FROM usuarios u JOIN roles r ON r.id = u.rol_id LEFT JOIN programas pr ON pr.id = u.programa_id
         ORDER BY r.nombre, u.nombre_completo`
    );
    res.json({ success: true, yo: req.user.id, cuentas: r.rows });
});

// El Administrador no puede cambiar su propia cuenta ni la de otro Administrador
async function cuentaEditable(req, idParam) {
    const id = parseInt(idParam, 10);
    if (!Number.isInteger(id)) throw httpError(400, 'Cuenta inválida');
    if (id === req.user.id) throw httpError(403, 'No puedes cambiar el estado de tu propia cuenta');
    const u = (await db.query(
        `SELECT u.id, u.fecha_vencimiento_acceso, r.nombre AS rol, u.fecha_vencimiento_acceso < ${HOY_SQL} AS vencida
         FROM usuarios u JOIN roles r ON r.id = u.rol_id WHERE u.id = $1`, [id]
    )).rows[0];
    if (!u) throw httpError(404, 'No se encontró la cuenta');
    if (u.rol === 'Administrador') throw httpError(403, 'Las cuentas de Administrador no se pueden cambiar desde aquí');
    return u;
}
const MOTIVOS_INACTIVO = ['Fin de contrato docente', 'Semestre finalizado', 'Retiro voluntario', 'Graduado', 'Otro'];

app.put('/api/gerente/cuentas/:id/estado', auth, rol('Administrador'), async (req, res) => {
    const u = await cuentaEditable(req, req.params.id);
    const estado = String((req.body || {}).estado || '');
    if (estado === 'INACTIVO_RETIRADO') {
        const motivo = String((req.body || {}).motivo || '');
        if (!MOTIVOS_INACTIVO.includes(motivo)) throw httpError(400, 'Elige el motivo');
        if (motivo === 'Fin de contrato docente' && u.rol !== 'Docente') {
            throw httpError(400, 'El motivo "Fin de contrato docente" solo aplica a docentes');
        }
        if (motivo === 'Graduado' && u.rol !== 'Estudiante') {
            throw httpError(400, 'El motivo "Graduado" solo aplica a estudiantes');
        }
        if (motivo === 'Graduado' && req.body?.confirmar_graduado !== true) {
            throw httpError(409, 'Confirmación requerida: marcar como Graduado habilita el certificado de culminación. Confirma explícitamente tras verificar malla y Paz y Salvo.');
        }
        // En estudiantes, el motivo define el estado académico (así la tasa de deserción refleja la realidad)
        await db.query(
            `UPDATE usuarios SET estado_cuenta = 'INACTIVO_RETIRADO', motivo_estado = $2::varchar,
                    estado_academico = CASE WHEN $3::text <> 'Estudiante' THEN estado_academico
                                            WHEN $2::varchar = 'Retiro voluntario' THEN 'RETIRADO_DESERTOR'
                                            WHEN $2::varchar = 'Graduado' THEN 'GRADUADO' ELSE estado_academico END
             WHERE id = $1`, [u.id, motivo, u.rol]);
        let asignaturasAfectadas = 0;
        if (u.rol === 'Docente') {
            asignaturasAfectadas = (await db.query('SELECT COUNT(*)::int AS total FROM asignaturas WHERE docente_id = $1', [u.id])).rows[0].total;
        }
        return res.json({
            success: true,
            asignaturas_afectadas: asignaturasAfectadas,
            message: asignaturasAfectadas > 0
                ? `Cuenta pasada a Inactivo. Atención: ${asignaturasAfectadas} asignatura(s) quedaron con docente inactivo; reasígnalas en Cursos y asignaturas.`
                : 'Cuenta pasada a Inactivo / Ya no continúa'
        });
    }
    if (estado !== 'ACTIVO') throw httpError(400, 'Estado inválido');
    // Si su fecha ya pasó, se le da 1 mes desde hoy (si no, volvería a quedar inactiva al instante)
    await db.query(
        `UPDATE usuarios SET estado_cuenta = 'ACTIVO', motivo_estado = 'Periodo vigente',
                estado_academico = CASE WHEN estado_academico = 'RETIRADO_DESERTOR' THEN 'ACTIVO' ELSE estado_academico END,
                fecha_vencimiento_acceso = CASE WHEN fecha_vencimiento_acceso < ${HOY_SQL} THEN ${HOY_SQL} + INTERVAL '1 month' ELSE fecha_vencimiento_acceso END
         WHERE id = $1`, [u.id]
    );
    res.json({ success: true, message: u.vencida ? 'Cuenta activada por 1 mes desde hoy' : 'Cuenta activada' });
});

// Renovar vigencia: +1 mes, +1 semestre (6 meses) o fecha exacta. Desde la fecha actual si aún no vence, si no desde hoy.
app.put('/api/gerente/cuentas/:id/vigencia', auth, rol('Administrador'), async (req, res) => {
    const u = await cuentaEditable(req, req.params.id);
    const v = String((req.body || {}).vigencia || '');
    const base = `GREATEST(COALESCE(fecha_vencimiento_acceso, ${HOY_SQL}), ${HOY_SQL})`;
    let expr, params = [u.id];
    if (v === '+1m') expr = `${base} + INTERVAL '1 month'`;
    else if (v === '+6m') expr = `${base} + INTERVAL '6 months'`;
    else if (fechaValida(v)) {
        const ok = (await db.query(`SELECT $1::date >= ${HOY_SQL} AS ok`, [v])).rows[0].ok;
        if (!ok) throw httpError(400, 'La fecha no puede ser anterior a hoy');
        expr = '$2::date'; params.push(v);
    } else throw httpError(400, 'Vigencia inválida');
    const r = await db.query(
        `UPDATE usuarios SET fecha_vencimiento_acceso = ${expr}, estado_cuenta = 'ACTIVO', motivo_estado = 'Periodo vigente',
                estado_academico = CASE WHEN estado_academico = 'RETIRADO_DESERTOR' THEN 'ACTIVO' ELSE estado_academico END
         WHERE id = $1 RETURNING fecha_vencimiento_acceso::text AS fecha_vencimiento_acceso`, params
    );
    res.json({ success: true, message: 'Vigencia renovada', fecha: r.rows[0].fecha_vencimiento_acceso });
});

// ---------- Pagos (ePayco Sandbox) ----------
function estadoEpayco(codigo) {
    const c = String(codigo);
    if (c === '1') return 'ACCEPTED';
    if (c === '3') return 'PENDING';
    return 'REJECTED';
}

// Actualiza una transacción sin permitir "degradar" una ya aceptada
// Campos de ePayco que se guardan como comprobante (sin datos de tarjeta)
const CAMPOS_EPAYCO = ['x_ref_payco', 'x_transaction_id', 'x_approval_code', 'x_bank_name', 'x_franchise', 'x_transaction_date',
    'x_amount', 'x_currency_code', 'x_response', 'x_test_request', 'x_description', 'x_id_invoice'];
const comprobanteEpayco = (d) => Object.fromEntries(CAMPOS_EPAYCO.filter((k) => d[k] !== undefined).map((k) => [k, String(d[k]).slice(0, 120)]));

// Aplica el resultado de ePayco. Solo pasa a ACCEPTED una vez (un aviso repetido no se aplica dos veces).
async function aplicarPago({ referencia, estado, refEpayco, monto, usuarioId, datos }) {
    const estadoAplicado = await conTransaccion(async (cli) => {
        const params = [referencia, estado, refEpayco, monto, datos ? JSON.stringify(comprobanteEpayco(datos)) : null];
        let extra = '';
        if (usuarioId) { params.push(usuarioId); extra = 'AND usuario_id = $6'; }
        const r = await cli.query(
            `UPDATE transacciones
             SET estado = $2, ref_epayco = $3, datos_epayco = COALESCE($5::jsonb, datos_epayco), updated_at = CURRENT_TIMESTAMP
             WHERE referencia_pago = $1 AND monto = $4 AND estado NOT IN ('ACCEPTED', 'ANULADO') ${extra}
             RETURNING id, estado, tipo, usuario_id, monto`,
            params
        );
        const t = r.rows[0];
        if (t && t.estado === 'ACCEPTED' && t.tipo === 'MATRICULA') await repartirPago(cli, t.usuario_id, t.id, t.monto);
        return t ? t.estado : null;
    });
    if (estadoAplicado) return estadoAplicado;
    const actual = await db.query(
        `SELECT estado FROM transacciones WHERE referencia_pago = $1 AND monto = $2 ${usuarioId ? 'AND usuario_id = $3' : ''}`,
        usuarioId ? [referencia, monto, usuarioId] : [referencia, monto]
    );
    return actual.rows[0] ? actual.rows[0].estado : null;
}

app.get('/api/pagos/estado', auth, async (req, res) => {
    const t = await db.query(
        `SELECT t.id, t.referencia_pago, t.monto, t.estado, t.created_at, t.tipo, t.medio, t.nota,
                COALESCE(t.datos_epayco->>'x_ref_payco', t.ref_epayco) AS ref_epayco,
                u.nombre_completo AS registrado_por,
                cert.codigo_verificacion AS certificado_codigo,
                (cert.id IS NOT NULL) AS usado,
                (SELECT string_agg(cm.concepto, ', ' ORDER BY cm.fecha_limite_pago, cm.id)
                 FROM abonos_matricula a JOIN cartera_matriculas cm ON cm.id = a.cartera_id
                 WHERE a.transaccion_id = t.id) AS aplicado_a
         FROM transacciones t
         LEFT JOIN usuarios u ON u.id = t.registrado_por
         LEFT JOIN certificados cert ON cert.transaccion_id = t.id
         WHERE t.usuario_id = $1 ORDER BY t.created_at DESC, t.id DESC LIMIT 100`,
        [req.user.id]
    );
    const transacciones = t.rows.map((r) => ({ ...r, monto: num(r.monto) }));
    res.json({
        success: true,
        transacciones
    });
});

app.post('/api/pagos/iniciar', auth, rol('Estudiante'), async (req, res) => {
    const b = req.body || {};
    if (b.concepto && b.concepto !== 'matricula') {
        throw httpError(400, 'El certificado no tiene costo: se genera gratis al finalizar el curso completo. Aquí solo se pagan módulos de matrícula.');
    }
    const m = await estadoMatricula(req.user.id);
    if (!m.opciones) throw httpError(400, 'No tienes módulos pendientes por pagar');
    const opcion = String(b.opcion || '');
    if (!['cuota', 'modulo', 'total'].includes(opcion)) throw httpError(400, 'Elige cómo quieres pagar');
    const monto = m.opciones[opcion];
    const tipo = 'MATRICULA';
    const descripcion = opcion === 'cuota' ? 'Cuota de matrícula CEPDECO' : opcion === 'modulo' ? `Pago ${m.proximo.concepto}` : 'Pago total de módulos CEPDECO';
    const referencia = nuevaReferencia(req.user.id);
    await db.query(
        `INSERT INTO transacciones (referencia_pago, usuario_id, monto, moneda, estado, tipo, medio) VALUES ($1, $2, $3, 'COP', 'PENDING', $4, 'ePayco')`,
        [referencia, req.user.id, monto, tipo]
    );
    res.json({
        success: true,
        referencia,
        monto,
        descripcion,
        publicKey: process.env.EPAYCO_PUBLIC_KEY,
        test: MODO_DEMO,
        confirmationUrl: `${PUBLIC_URL}/api/pagos/webhook`
    });
});

// Firma de ePayco: solo quien tiene las llaves del comercio (CEPDECO) puede producirla
function firmaEpaycoValida(d) {
    if (!process.env.EPAYCO_P_KEY || !process.env.EPAYCO_CUSTOMER_ID || !d.x_signature) return false;
    const firma = crypto
        .createHash('sha256')
        .update([process.env.EPAYCO_CUSTOMER_ID, process.env.EPAYCO_P_KEY, d.x_ref_payco, d.x_transaction_id, d.x_amount, d.x_currency_code].join('^'))
        .digest('hex');
    return safeEqual(firma, String(d.x_signature));
}
// En la demo los pagos de prueba (Sandbox) son lo esperado. Con MODO_DEMO=off se rechazan, igual que otra moneda.
function problemaPagoReal(d) {
    if (MODO_DEMO) return null;
    if (String(d.x_test_request).toUpperCase() === 'TRUE') return 'Es un pago de prueba, no un pago real';
    if (String(d.x_currency_code).toUpperCase() !== 'COP') return 'El pago no está en pesos colombianos';
    return null;
}

// El frontend llama aquí al volver de ePayco (?ref_payco=...). Se valida directo con ePayco.
app.post('/api/pagos/confirmar', auth, async (req, res) => {
    const refPayco = String((req.body || {}).ref_payco || '');
    if (!/^[A-Za-z0-9_-]{3,60}$/.test(refPayco)) {
        return res.status(400).json({ success: false, message: 'Referencia de pago inválida' });
    }
    let data;
    try {
        const r = await axios.get(`https://secure.epayco.co/validation/v1/reference/${refPayco}`, { timeout: 10000 });
        data = r.data && r.data.data;
        if (!r.data || !r.data.success || !data) throw new Error('Respuesta sin datos');
    } catch (e) {
        return res.status(502).json({ success: false, message: 'No se pudo validar el pago con ePayco, intenta de nuevo' });
    }
    // Con pagos reales (MODO_DEMO=off): la transacción debe estar firmada con las llaves de CEPDECO
    // (así se sabe que es de su comercio), no ser de prueba y estar en pesos.
    if (!MODO_DEMO) {
        const problema = !firmaEpaycoValida(data) ? 'El pago no pertenece al comercio de CEPDECO' : problemaPagoReal(data);
        if (problema) return res.status(400).json({ success: false, message: problema });
    }
    const estado = await aplicarPago({
        referencia: data.x_id_invoice,
        estado: estadoEpayco(data.x_cod_response),
        refEpayco: refPayco,
        monto: data.x_amount,
        usuarioId: req.user.id,
        datos: data
    });
    if (!estado) return res.status(404).json({ success: false, message: 'No se encontró una transacción tuya con esa referencia' });
    res.json({ success: true, estado });
});

// Webhook de ePayco (solo funciona con URL pública, ej. Render). Se valida la firma.
app.post('/api/pagos/webhook', async (req, res) => {
    const b = req.body || {};
    if (!process.env.EPAYCO_P_KEY || !process.env.EPAYCO_CUSTOMER_ID) {
        console.warn('[ePayco Webhook] Falta EPAYCO_P_KEY o EPAYCO_CUSTOMER_ID: no se puede validar la firma, se ignora');
        return res.status(503).send('Webhook no configurado');
    }
    console.log(`[ePayco Webhook] Ref: ${b.x_ref_payco} | Factura: ${b.x_id_invoice} | Código: ${b.x_cod_response}`);
    if (!firmaEpaycoValida(b)) {
        console.warn('[ePayco Webhook] Firma inválida, se ignora');
        return res.status(400).send('Firma inválida');
    }
    const problema = problemaPagoReal(b);
    if (problema) {
        console.warn(`[ePayco Webhook] ${problema}, se ignora`);
        return res.status(400).send(problema);
    }
    await aplicarPago({
        referencia: b.x_id_invoice,
        estado: estadoEpayco(b.x_cod_response),
        refEpayco: b.x_ref_payco,
        monto: b.x_amount,
        datos: b
    });
    res.status(200).send('OK');
});

// ---------- Certificados ----------
// El certificado es GRATUITO y solo se genera al culminar el curso completo (todas las asignaturas del programa aprobadas y paz y salvo en módulos).
const TIPO_CERTIFICADO_CULMINACION = 'Certificado de Culminación de Estudios y Paz y Salvo';

async function elegibilidadCertificado(usuarioId) {
    const [uRes, mat] = await Promise.all([
        db.query(
            `SELECT u.programa_id, u.estado_academico, p.nombre AS programa, p.tipo AS programa_tipo
             FROM usuarios u LEFT JOIN programas p ON p.id = u.programa_id WHERE u.id = $1`,
            [usuarioId]
        ),
        estadoMatricula(usuarioId)
    ]);
    const u = uRes.rows[0];
    const tieneModulos = mat.cobros.length > 0;
    const esGraduado = u?.estado_academico === 'GRADUADO';
    const pazYSalvo = (tieneModulos || esGraduado) && mat.saldoTotal <= 0;
    if (!u || !u.programa_id) {
        return {
            elegible: false,
            motivo: 'No tienes un programa o curso asignado.',
            programa: null,
            aprobadas: 0,
            totalMalla: 0,
            cursoCompleto: false,
            tieneModulos,
            saldoTotal: mat.saldoTotal,
            pazYSalvo
        };
    }

    const [mallaRes, notasRes] = await Promise.all([
        db.query(`SELECT asignatura_id FROM programa_asignaturas WHERE programa_id = $1`, [u.programa_id]),
        db.query(
            `SELECT m.asignatura_id, m.id AS matricula_id, m.periodo, m.estado,
                    MAX(CASE WHEN c.corte = 1 THEN c.nota END) AS c1,
                    MAX(CASE WHEN c.corte = 2 THEN c.nota END) AS c2,
                    MAX(CASE WHEN c.corte = 3 THEN c.nota END) AS c3
             FROM matriculas m LEFT JOIN calificaciones c ON c.matricula_id = m.id
             WHERE m.estudiante_id = $1 AND m.estado = 'activa'
             GROUP BY m.asignatura_id, m.id, m.periodo, m.estado`,
            [usuarioId]
        )
    ]);

    const mallaIds = new Set(mallaRes.rows.map((r) => r.asignatura_id));
    const { aprobadasIds } = evaluarHistorialAsignaturas(notasRes.rows.filter((row) => mallaIds.has(row.asignatura_id)));

    const totalMalla = mallaIds.size;
    const aprobadas = esGraduado ? totalMalla : aprobadasIds.size;
    const cursoCompleto = totalMalla > 0 && (esGraduado || aprobadas >= totalMalla);
    let motivo = null;
    if (!cursoCompleto) {
        motivo = totalMalla
            ? `El certificado solo se genera al terminar el curso completo: llevas ${aprobadas} de ${totalMalla} asignaturas aprobadas.`
            : 'Tu programa aún no tiene malla curricular configurada.';
    } else if (!tieneModulos && !esGraduado) {
        motivo = 'Aún no tienes módulos de matrícula registrados en tu estado de cuenta. Solicita a Secretaría la validación de tu cartera para habilitar el certificado.';
    } else if (!pazYSalvo) {
        motivo = `Debes estar a Paz y Salvo con todos los módulos del curso para generar el certificado (saldo pendiente: $${Math.round(mat.saldoTotal).toLocaleString('es-CO')} COP).`;
    }

    return {
        elegible: cursoCompleto && pazYSalvo,
        motivo,
        programa: nombrePrograma(u.programa, u.programa_tipo),
        aprobadas,
        totalMalla,
        cursoCompleto,
        tieneModulos,
        saldoTotal: mat.saldoTotal,
        pazYSalvo
    };
}

app.get('/api/certificados/mios', auth, async (req, res) => {
    const [r, elegibilidad] = await Promise.all([
        db.query(
            `SELECT codigo_verificacion, tipo_certificado, fecha_emision FROM certificados
             WHERE usuario_id = $1 AND activo ORDER BY id DESC`,
            [req.user.id]
        ),
        elegibilidadCertificado(req.user.id)
    ]);
    res.json({ success: true, certificados: r.rows, elegibilidad });
});

app.post('/api/certificados', auth, rol('Estudiante'), async (req, res) => {
    const el = await elegibilidadCertificado(req.user.id);
    if (!el.elegible) {
        return res.status(el.cursoCompleto && el.tieneModulos && !el.pazYSalvo ? 402 : 400).json({ success: false, message: el.motivo });
    }
    const { codigo, reutilizado } = await conTransaccion(async (cli) => {
        await cli.query('SELECT id FROM usuarios WHERE id = $1 FOR UPDATE', [req.user.id]);
        const previo = await cli.query(
            `SELECT codigo_verificacion FROM certificados
             WHERE usuario_id = $1 AND tipo_certificado = $2 AND activo
             ORDER BY id DESC LIMIT 1`,
            [req.user.id, TIPO_CERTIFICADO_CULMINACION]
        );
        if (previo.rows[0]) {
            return { codigo: previo.rows[0].codigo_verificacion, reutilizado: true };
        }
        const nuevoCodigo = `CEP-${new Date().getFullYear()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
        await cli.query(
            `INSERT INTO certificados (codigo_verificacion, usuario_id, tipo_certificado, transaccion_id)
             VALUES ($1, $2, $3, NULL)`,
            [nuevoCodigo, req.user.id, TIPO_CERTIFICADO_CULMINACION]
        );
        return { codigo: nuevoCodigo, reutilizado: false };
    });
    res.status(reutilizado ? 200 : 201).json({ success: true, codigo, reutilizado });
});

function dibujarCertificadoPdf(doc, { cert, filas, periodos, urlVerificacion, qr }) {
    const margen = 48;
    const x0 = margen;
    const anchoUtil = doc.page.width - margen * 2;
    const xFin = x0 + anchoUtil;
    const yLimite = doc.page.height - margen;
    const cols = [x0, 302, 348, 394, 440, 490];
    const anchos = [248, 42, 42, 42, 46, 74];

    const dibujarMarcaDeAgua = () => {
        if (!MODO_DEMO) return;
        doc.save().rotate(-35, { origin: [306, 396] }).fontSize(46).fillColor('#c53030').fillOpacity(0.18)
            .text('DOCUMENTO DE PRUEBA', 0, 340, { width: 612, align: 'center', lineBreak: false })
            .fontSize(24).text('Sin validez · Versión de demostración', 0, 410, { width: 612, align: 'center', lineBreak: false }).restore();
    };

    const dibujarEncabezadoTabla = (yIni) => {
        doc.fontSize(8.5).fillColor('#4a5568');
        ['Asignatura', 'Corte 1', 'Corte 2', 'Corte 3', 'Acum.', 'Estado'].forEach((t, i) =>
            doc.text(t, cols[i], yIni, { width: anchos[i], lineBreak: false })
        );
        const yRes = yIni + 16;
        doc.moveTo(x0, yRes - 3).lineTo(xFin, yRes - 3).strokeColor('#cbd5e0').stroke();
        return yRes;
    };

    doc.fontSize(20).fillColor('#2b6cb0').text('CEPDECO', { align: 'center' });
    doc.fontSize(9.5).fillColor('#718096').text(RAZON_SOCIAL, { align: 'center' });
    doc.fontSize(8.5).text(`NIT ${NIT} · Licencia de funcionamiento: ${LICENCIA}`, { align: 'center' });
    doc.moveDown(1);
    doc.fontSize(14).fillColor('#2d3748').text(cert.tipo_certificado.toUpperCase(), { align: 'center' });
    doc.moveDown(0.8);
    doc.fontSize(10).fillColor('#2d3748').text(
        `La Corporación certifica que ${cert.nombre_completo} (usuario ${cert.username}) ha culminado satisfactoriamente ` +
        `el plan de estudios del curso completo y se encuentra a paz y salvo por concepto de matrícula, ` +
        `con el siguiente registro de calificaciones:`,
        { align: 'justify' }
    );
    doc.moveDown(0.5);
    doc.fontSize(9.5).fillColor('#2d3748')
        .text(!cert.programa ? 'Programa: Sin asignar' : cert.programa_tipo === 'CURSO' ? `Curso: ${cert.programa}`
            : `Programa técnico laboral: ${cert.programa} (Resolución ${cert.programa_resolucion})`, x0)
        .text(`Periodo: ${periodos}`, x0);
    doc.moveDown(0.6);

    let y = dibujarEncabezadoTabla(doc.y);
    doc.fontSize(8.5).fillColor('#2d3748');
    filas.forEach((row) => {
        const r = resumenNotas(row.c1, row.c2, row.c3);
        const fila = [row.nombre, ...r.notas.map((v) => (v === null ? '-' : v.toFixed(1))), r.acumulado.toFixed(2), r.estado];
        const altoNombre = doc.heightOfString(row.nombre, { width: anchos[0] });
        const altoFila = Math.max(15, Math.ceil(altoNombre) + 4);
        if (y + altoFila > yLimite) {
            dibujarMarcaDeAgua();
            doc.addPage();
            y = dibujarEncabezadoTabla(margen);
            doc.fontSize(8.5).fillColor('#2d3748');
        }
        doc.text(fila[0], cols[0], y, { width: anchos[0] });
        for (let i = 1; i < fila.length; i++) {
            doc.text(fila[i], cols[i], y, { width: anchos[i], lineBreak: false });
        }
        y += altoFila;
    });

    const ALTO_BLOQUE_FINAL = 224;
    if (y + ALTO_BLOQUE_FINAL > yLimite) {
        dibujarMarcaDeAgua();
        doc.addPage();
        y = margen;
    }

    doc.y = y + 10;
    doc.fontSize(8.5).fillColor('#718096')
        .text(`Nota mínima aprobatoria: ${NOTA_MINIMA.toFixed(1)}. El estado se define al tener los 3 cortes.`, x0, doc.y)
        .text(`Fecha de emisión: ${new Date(cert.fecha_emision).toLocaleDateString('es-CO')}`, x0);

    const fy = y + 72;
    doc.moveTo(206, fy).lineTo(406, fy).strokeColor('#4a5568').stroke();
    if (FIRMA_CERTIFICADO) {
        doc.fontSize(10).fillColor('#2d3748').text(FIRMA_CERTIFICADO.nombre, x0, fy + 6, { width: anchoUtil, align: 'center' });
        doc.fontSize(9).fillColor('#4a5568').text(FIRMA_CERTIFICADO.cargo, x0, doc.y, { width: anchoUtil, align: 'center' });
    } else {
        doc.fontSize(10).fillColor('#2d3748').text('Dirección General', x0, fy + 6, { width: anchoUtil, align: 'center' });
        doc.fontSize(9).fillColor('#4a5568').text('CEPDECO', x0, doc.y, { width: anchoUtil, align: 'center' });
    }

    const qrY = Math.max(fy + 46, 560);
    doc.image(qr, x0, qrY, { width: 96 });
    doc.fontSize(9.5).fillColor('#2d3748').text('Verificación pública', 160, qrY + 8);
    doc.fontSize(8.5).fillColor('#4a5568')
        .text(`Código: ${cert.codigo_verificacion}`, 160, qrY + 24)
        .text('Escanee el código QR para validar la autenticidad', 160, qrY + 38)
        .text(urlVerificacion, 160, qrY + 52, { width: 400 });

    dibujarMarcaDeAgua();
}

app.get('/api/certificados/:codigo/pdf', auth, async (req, res) => {
    const c = await db.query(
        `SELECT c.codigo_verificacion, c.tipo_certificado, c.fecha_emision, c.usuario_id,
                u.nombre_completo, u.username, p.nombre AS programa, p.resolucion AS programa_resolucion, p.tipo AS programa_tipo
         FROM certificados c JOIN usuarios u ON u.id = c.usuario_id
         LEFT JOIN programas p ON p.id = u.programa_id
         WHERE c.codigo_verificacion = $1 AND c.activo`,
        [req.params.codigo]
    );
    const cert = c.rows[0];
    if (!cert) return res.status(404).json({ success: false, message: 'Certificado no encontrado' });
    if (cert.usuario_id !== req.user.id && req.user.rol !== 'Administrador') {
        return res.status(403).json({ success: false, message: 'No tienes acceso a este certificado' });
    }
    const n = await db.query(
        `SELECT a.nombre, m.periodo,
                MAX(CASE WHEN c.corte = 1 THEN c.nota END) AS c1,
                MAX(CASE WHEN c.corte = 2 THEN c.nota END) AS c2,
                MAX(CASE WHEN c.corte = 3 THEN c.nota END) AS c3
         FROM matriculas m JOIN asignaturas a ON a.id = m.asignatura_id
         LEFT JOIN calificaciones c ON c.matricula_id = m.id
         WHERE m.estudiante_id = $1 AND m.estado = 'activa'
         GROUP BY a.nombre, m.periodo ORDER BY m.periodo DESC, a.nombre`,
        [cert.usuario_id]
    );
    const periodos = [...new Set(n.rows.map((row) => row.periodo))].join(', ') || periodoActual();
    const urlVerificacion = `${PUBLIC_URL}/verificar/${cert.codigo_verificacion}`;
    const qr = await QRCode.toBuffer(urlVerificacion, { width: 220, margin: 1 });

    const doc = new PDFDocument({ size: 'LETTER', margin: 48 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${cert.codigo_verificacion}.pdf"`);
    doc.pipe(res);
    dibujarCertificadoPdf(doc, { cert, filas: n.rows, periodos, urlVerificacion, qr });
    doc.end();
});

// Verificación pública (la que abre el QR)
async function buscarCertificado(codigo) {
    const r = await db.query(
        `SELECT c.codigo_verificacion, c.tipo_certificado, c.fecha_emision, u.nombre_completo
         FROM certificados c JOIN usuarios u ON u.id = c.usuario_id
         WHERE c.codigo_verificacion = $1 AND c.activo`,
        [codigo]
    );
    return r.rows[0] || null;
}

app.get('/api/verificar/:codigo', async (req, res) => {
    const c = await buscarCertificado(req.params.codigo);
    if (!c) return res.status(404).json({ valido: false });
    res.json({ valido: true, codigo: c.codigo_verificacion, titular: c.nombre_completo, tipo: c.tipo_certificado, fecha_emision: c.fecha_emision });
});

app.get('/verificar/:codigo', async (req, res) => {
    const c = await buscarCertificado(req.params.codigo);
    const caja = c
        ? `<p class="estado ok"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></svg>Certificado válido</p>
           <p class="nota">Este documento fue emitido por CEPDECO y está activo.</p>
           ${MODO_DEMO ? '<p class="nota"><strong>Versión de demostración:</strong> este es un certificado de prueba y no tiene validez académica.</p>' : ''}
           <dl>
             <dt>Titular</dt><dd>${escapeHtml(c.nombre_completo)}</dd>
             <dt>Documento</dt><dd>${escapeHtml(c.tipo_certificado)}</dd>
             <dt>Código</dt><dd class="codigo">${escapeHtml(c.codigo_verificacion)}</dd>
             <dt>Emitido</dt><dd>${new Date(c.fecha_emision).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' })}</dd>
           </dl>`
        : `<p class="estado error"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m9 9 6 6M15 9l-6 6"/></svg>Certificado no encontrado</p>
           <p class="nota">El código <strong class="codigo">${escapeHtml(req.params.codigo)}</strong> no corresponde a ningún certificado activo emitido por CEPDECO.
           Revisa que lo hayas escrito completo o escanea de nuevo el QR.</p>`;
    res.status(c ? 200 : 404).send(`<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Verificación de certificado - CEPDECO</title>
<link rel="stylesheet" href="/fonts/fonts.css">
<style>
  :root { --azul:#1d3a8a; --azul-oscuro:#14295f; --amarillo:#f2c200; --rojo:#d52b1e; --tinta:#1b2330; --tinta-2:#46505f; --tinta-3:#5f6a79;
          --linea:#e1e5eb; --fondo:#f3f5f8; --ok-fondo:#e6f4ea; --ok-tinta:#1b5e31; --error-fondo:#fdeceb; --error-tinta:#9f2318; }
  * { box-sizing:border-box; margin:0; padding:0; }
  body { font-family:'Source Sans 3','Segoe UI',system-ui,sans-serif; font-size:1rem; line-height:1.5; background:var(--fondo); color:var(--tinta); min-height:100vh; display:flex; flex-direction:column; }
  ::selection { background:#eaeffa; color:var(--azul-oscuro); }
  .barra { background:var(--azul-oscuro); color:#fff; padding:12px 32px; display:flex; align-items:baseline; gap:12px; }
  .barra strong { font-size:1.25rem; font-weight:700; letter-spacing:.02em; }
  .barra span { font-size:.9375rem; color:#c9d3ea; padding-left:12px; border-left:1px solid rgba(255,255,255,.3); }
  .franja { height:4px; background:linear-gradient(90deg,var(--amarillo) 0 50%,var(--azul) 50% 75%,var(--rojo) 75% 100%); }
  main { flex:1; display:flex; justify-content:center; align-items:flex-start; padding:48px 16px; }
  .tarjeta { background:#fff; border:1px solid var(--linea); border-radius:12px; padding:32px; width:100%; max-width:480px; }
  .logo { display:block; width:120px; height:auto; margin:0 auto 16px; }
  h1 { font-size:1.125rem; font-weight:600; color:var(--tinta-2); text-align:center; margin-bottom:24px; }
  .estado { display:flex; align-items:center; gap:10px; font-size:1.375rem; font-weight:700; padding:12px 16px; border-radius:10px; }
  .estado svg { width:26px; height:26px; flex:none; fill:none; stroke:currentColor; stroke-width:2; stroke-linecap:round; stroke-linejoin:round; }
  .estado.ok { background:var(--ok-fondo); color:var(--ok-tinta); }
  .estado.error { background:var(--error-fondo); color:var(--error-tinta); }
  .nota { color:var(--tinta-3); font-size:.9375rem; margin:12px 0 0; text-wrap:pretty; }
  dl { display:grid; grid-template-columns:auto 1fr; gap:10px 20px; margin-top:20px; padding-top:20px; border-top:1px solid var(--linea); }
  dt { color:var(--tinta-3); font-size:.875rem; font-weight:600; }
  dd { font-weight:600; overflow-wrap:anywhere; }
  .codigo { font-variant-numeric:tabular-nums; letter-spacing:.02em; overflow-wrap:anywhere; }
  footer { text-align:center; color:var(--tinta-3); font-size:.8125rem; padding:0 16px 32px; }
  @media (max-width:520px) { .barra { padding:10px 16px; } .barra span { display:none; } .tarjeta { padding:24px 20px; } main { padding:24px 16px; } }
</style></head>
<body>
<header class="barra"><strong>CEPDECO</strong><span>Verificación de certificados</span></header>
<div class="franja"></div>
<main><div class="tarjeta">
  <img class="logo" src="/img/logo-cepdeco.png" width="360" height="307" alt="CEPDECO">
  <h1>Verificación pública de certificados</h1>
  ${caja}
</div></main>
<footer>${RAZON_SOCIAL} · NIT ${NIT}<br>Licencia de funcionamiento: ${LICENCIA}<br>
<a href="/legal/privacidad.html">Tratamiento de datos</a> · <a href="/legal/terminos.html">Términos de uso</a></footer>
</body></html>`);
});

// ---------- Errores ----------
app.use('/api', (req, res) => res.status(404).json({ success: false, message: 'Ruta no encontrada' }));

// Errores de conexión con la BD: clave incorrecta (28P01), servidor caído o sin respuesta
const esErrorDeBD = (err) =>
    ['28P01', '28000', '57P01', '53300', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET'].includes(err.code) ||
    /timeout|Connection terminated|credentials/i.test(err.message || '');

app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.type === 'entity.parse.failed') return res.status(400).json({ success: false, message: 'JSON inválido' });
    if (err.type === 'entity.too.large') return res.status(413).json({ success: false, message: 'El archivo es muy grande (máximo 2 MB)' });
    if (err.status && err.status < 500) return res.status(err.status).json({ success: false, message: err.message });
    if (esErrorDeBD(err)) {
        console.error(`❌ Sin conexión con la BD (${err.code || 'sin código'}): ${err.message}`);
        return res.status(503).json({ success: false, message: 'El portal no pudo conectarse a la base de datos. Intenta de nuevo en un momento.' });
    }
    console.error('Error:', err);
    res.status(500).json({ success: false, message: 'Error interno del servidor' });
});

if (require.main === module) {
    app.listen(PORT, () => console.log(`🚀 Servidor Backend corriendo exitosamente en el puerto ${PORT}`));
}

app._interno = { conTransaccion, dibujarCertificadoPdf };
module.exports = app;
