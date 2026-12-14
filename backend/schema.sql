-- Esquema CEPDECO (idempotente: se puede correr varias veces sin romper datos)

CREATE TABLE IF NOT EXISTS roles (
    id SERIAL PRIMARY KEY,
    nombre VARCHAR(50) UNIQUE NOT NULL
);
INSERT INTO roles (nombre) VALUES ('Estudiante'), ('Docente'), ('Administrador')
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS usuarios (
    id SERIAL PRIMARY KEY,
    username VARCHAR(50) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    nombre_completo VARCHAR(100) NOT NULL,
    email VARCHAR(100) UNIQUE NOT NULL,
    rol_id INT REFERENCES roles(id),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS transacciones (
    id SERIAL PRIMARY KEY,
    referencia_pago VARCHAR(100) UNIQUE NOT NULL,
    usuario_id INT REFERENCES usuarios(id),
    monto DECIMAL(10,2) NOT NULL,
    moneda VARCHAR(3) DEFAULT 'COP',
    estado VARCHAR(20) DEFAULT 'PENDING', -- PENDING, ACCEPTED, REJECTED
    ref_epayco VARCHAR(100),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS certificados (
    id SERIAL PRIMARY KEY,
    codigo_verificacion VARCHAR(50) UNIQUE NOT NULL,
    usuario_id INT REFERENCES usuarios(id),
    tipo_certificado VARCHAR(100) NOT NULL,
    fecha_emision TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    activo BOOLEAN DEFAULT TRUE
);
-- Cada certificado consume UN pago aceptado (evita reusar el mismo pago)
ALTER TABLE certificados ADD COLUMN IF NOT EXISTS transaccion_id INT UNIQUE REFERENCES transacciones(id);

-- Módulo académico
CREATE TABLE IF NOT EXISTS asignaturas (
    id SERIAL PRIMARY KEY,
    nombre VARCHAR(150) UNIQUE NOT NULL,
    docente_id INT REFERENCES usuarios(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS matriculas (
    id SERIAL PRIMARY KEY,
    estudiante_id INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    asignatura_id INT NOT NULL REFERENCES asignaturas(id) ON DELETE CASCADE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS calificaciones (
    id SERIAL PRIMARY KEY,
    matricula_id INT NOT NULL REFERENCES matriculas(id) ON DELETE RESTRICT,
    corte SMALLINT NOT NULL CHECK (corte BETWEEN 1 AND 3),
    nota NUMERIC(3,2) NOT NULL CHECK (nota BETWEEN 0 AND 5),
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (matricula_id, corte)
);

-- Programas técnicos laborales (resoluciones confirmadas por CEPDECO)
CREATE TABLE IF NOT EXISTS programas (
    id SERIAL PRIMARY KEY,
    nombre VARCHAR(150) UNIQUE NOT NULL,
    resolucion VARCHAR(20) NOT NULL
);
INSERT INTO programas (nombre, resolucion) VALUES
    ('Asistente de Educación para la Primera Infancia', '007785'),
    ('Seguridad Ocupacional y Laboral', '007837'),
    ('Auxiliar Administrativo', '007778'),
    ('Auxiliar en Servicios Farmacéuticos', '011644'),
    ('Auxiliar en Enfermería', '011689')
ON CONFLICT (nombre) DO NOTHING;

-- Cada estudiante queda ligado a un programa
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS programa_id INT REFERENCES programas(id) ON DELETE SET NULL;

-- Cuentas con clave temporal: deben cambiarla al entrar
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS debe_cambiar_clave BOOLEAN NOT NULL DEFAULT FALSE;

-- Cada asignatura puede pertenecer a un curso (programa); NULL = asignatura general
ALTER TABLE asignaturas ADD COLUMN IF NOT EXISTS programa_id INT REFERENCES programas(id) ON DELETE SET NULL;

-- Periodo de la matrícula: 2026-A (enero a junio) / 2026-B (julio a diciembre)
ALTER TABLE matriculas ADD COLUMN IF NOT EXISTS periodo VARCHAR(7);
UPDATE matriculas
SET periodo = TO_CHAR(created_at, 'YYYY') || CASE WHEN EXTRACT(MONTH FROM created_at) <= 6 THEN '-A' ELSE '-B' END
WHERE periodo IS NULL;
ALTER TABLE matriculas ALTER COLUMN periodo SET NOT NULL;
ALTER TABLE matriculas DROP CONSTRAINT IF EXISTS matriculas_estudiante_id_asignatura_id_key;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'matriculas_periodo_formato') THEN
        ALTER TABLE matriculas ADD CONSTRAINT matriculas_periodo_formato CHECK (periodo ~ '^[0-9]{4}-[AB]$');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'matriculas_estudiante_asignatura_periodo_key') THEN
        ALTER TABLE matriculas ADD CONSTRAINT matriculas_estudiante_asignatura_periodo_key UNIQUE (estudiante_id, asignatura_id, periodo);
    END IF;
END $$;

-- Registro de aceptación de los documentos legales (Términos y Política de Tratamiento de Datos).
-- Una fila por usuario y versión: al publicar una versión nueva, todos deben aceptarla otra vez.
CREATE TABLE IF NOT EXISTS aceptaciones_legales (
    id SERIAL PRIMARY KEY,
    usuario_id INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    version VARCHAR(20) NOT NULL,
    aceptado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ip VARCHAR(64),
    user_agent VARCHAR(300),
    UNIQUE (usuario_id, version)
);

-- Identificación y contacto de cada usuario (para buscarlo por cédula o teléfono). Todas opcionales.
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS tipo_documento VARCHAR(5);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS documento VARCHAR(20);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS telefono VARCHAR(20);
CREATE UNIQUE INDEX IF NOT EXISTS usuarios_documento_unico ON usuarios (documento) WHERE documento IS NOT NULL;

-- ---------- Administración: datos para análisis, vigencia de cuentas y cartera de matrículas ----------
-- El sistema maneja únicamente 3 roles: Estudiante, Docente y Administrador (cartera, pagos en caja y vigencia de cuentas).
UPDATE usuarios
SET rol_id = (SELECT id FROM roles WHERE nombre = 'Administrador')
WHERE rol_id IN (SELECT id FROM roles WHERE nombre IN ('Gerente', 'Secretaria'));
DELETE FROM roles WHERE nombre IN ('Gerente', 'Secretaria');
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS municipio VARCHAR(40);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS jornada VARCHAR(10);
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS estado_academico VARCHAR(20) NOT NULL DEFAULT 'ACTIVO';
-- Vigencia: un único estado guardado (ACTIVO / INACTIVO_RETIRADO) + la fecha. "Por vencer" se calcula, no se guarda.
-- fecha_vencimiento_acceso NULL = sin vencimiento.
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS estado_cuenta VARCHAR(20) NOT NULL DEFAULT 'ACTIVO';
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS fecha_vencimiento_acceso DATE;
ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS motivo_estado VARCHAR(80) NOT NULL DEFAULT 'Periodo vigente';
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usuarios_municipio_valido') THEN
        ALTER TABLE usuarios ADD CONSTRAINT usuarios_municipio_valido
            CHECK (municipio IS NULL OR municipio IN ('Valledupar', 'Agustín Codazzi', 'La Paz', 'San Diego', 'Manaure', 'Becerril'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usuarios_jornada_valida') THEN
        ALTER TABLE usuarios ADD CONSTRAINT usuarios_jornada_valida
            CHECK (jornada IS NULL OR jornada IN ('Mañana', 'Tarde', 'Sabatino', 'Nocturno'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usuarios_estado_academico_valido') THEN
        ALTER TABLE usuarios ADD CONSTRAINT usuarios_estado_academico_valido
            CHECK (estado_academico IN ('ACTIVO', 'RETIRADO_DESERTOR', 'GRADUADO'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'usuarios_estado_cuenta_valido') THEN
        ALTER TABLE usuarios ADD CONSTRAINT usuarios_estado_cuenta_valido
            CHECK (estado_cuenta IN ('ACTIVO', 'INACTIVO_RETIRADO'));
    END IF;
END $$;
-- Matrícula del periodo: valor y fecha límite. Lo pagado sale de la suma de abonos (no se guarda dos veces);
-- saldo, días y estado de pago se calculan en la consulta.
CREATE TABLE IF NOT EXISTS cartera_matriculas (
    id SERIAL PRIMARY KEY,
    estudiante_id INT NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    periodo VARCHAR(7) NOT NULL CHECK (periodo ~ '^[0-9]{4}-[AB]$'),
    valor_total NUMERIC(12,2) NOT NULL CHECK (valor_total > 0),
    fecha_limite_pago DATE NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (estudiante_id, periodo)
);
-- Cada abono queda registrado con quién lo hizo (trazabilidad). Solo Administrador los crea.
CREATE TABLE IF NOT EXISTS abonos_matricula (
    id SERIAL PRIMARY KEY,
    cartera_id INT NOT NULL REFERENCES cartera_matriculas(id) ON DELETE CASCADE,
    monto NUMERIC(12,2) NOT NULL CHECK (monto > 0),
    fecha DATE NOT NULL DEFAULT CURRENT_DATE,
    nota VARCHAR(120),
    registrado_por INT REFERENCES usuarios(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS abonos_cartera_idx ON abonos_matricula (cartera_id);

-- ---------- Pagos por módulos (cuota semanal, módulo o todo, en línea o en secretaría) ----------
-- Cada fila de cartera_matriculas es un cobro (un módulo de un mes). Se cobra desde "desde" (inicio del mes) y vence en fecha_limite_pago.
ALTER TABLE cartera_matriculas ADD COLUMN IF NOT EXISTS concepto VARCHAR(80) NOT NULL DEFAULT 'Matrícula del periodo';
ALTER TABLE cartera_matriculas ADD COLUMN IF NOT EXISTS desde DATE NOT NULL DEFAULT CURRENT_DATE;
ALTER TABLE cartera_matriculas DROP CONSTRAINT IF EXISTS cartera_matriculas_estudiante_id_periodo_key;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cartera_cobro_unico') THEN
        ALTER TABLE cartera_matriculas ADD CONSTRAINT cartera_cobro_unico UNIQUE (estudiante_id, periodo, concepto);
    END IF;
END $$;
-- Todo pago (en línea o en caja) es una transacción; el recibo es la transacción. tipo separa certificado de matrícula.
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS tipo VARCHAR(12) NOT NULL DEFAULT 'CERTIFICADO';
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS medio VARCHAR(20) NOT NULL DEFAULT 'ePayco';
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS registrado_por INT REFERENCES usuarios(id) ON DELETE SET NULL;
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS nota VARCHAR(120);
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS anulado_por INT REFERENCES usuarios(id) ON DELETE SET NULL;
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS motivo_anulacion TEXT;
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS detalle_anulado JSONB;
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(100);
CREATE UNIQUE INDEX IF NOT EXISTS transacciones_idempotency_key_idx
    ON transacciones (idempotency_key) WHERE idempotency_key IS NOT NULL;
-- Comprobante de ePayco guardado automáticamente (referencia, autorización, banco, fecha...): prueba del pago sin capturas
ALTER TABLE transacciones ADD COLUMN IF NOT EXISTS datos_epayco JSONB;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'transacciones_tipo_valido') THEN
        ALTER TABLE transacciones ADD CONSTRAINT transacciones_tipo_valido CHECK (tipo IN ('CERTIFICADO', 'MATRICULA'));
    END IF;
END $$;
-- Cada abono es la parte de un pago aplicada a un módulo (un pago puede cubrir varios módulos)
ALTER TABLE abonos_matricula ADD COLUMN IF NOT EXISTS transaccion_id INT REFERENCES transacciones(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS abonos_transaccion_idx ON abonos_matricula (transaccion_id);

-- ---------- Programas y malla curricular (información enviada por CEPDECO, noviembre de 2026) ----------
-- tipo: TECNICO (técnico laboral con resolución) o CURSO (curso corto sin resolución: no puede usar el título "Técnico Laboral").
-- unidad: cómo se agrupa la malla (por semestre o por mes).
ALTER TABLE programas ALTER COLUMN resolucion DROP NOT NULL;
ALTER TABLE programas ADD COLUMN IF NOT EXISTS tipo VARCHAR(10) NOT NULL DEFAULT 'TECNICO';
ALTER TABLE programas ADD COLUMN IF NOT EXISTS duracion_meses SMALLINT;
ALTER TABLE programas ADD COLUMN IF NOT EXISTS unidad VARCHAR(10) NOT NULL DEFAULT 'semestre';
ALTER TABLE programas ADD COLUMN IF NOT EXISTS modalidad VARCHAR(80);
ALTER TABLE programas ADD COLUMN IF NOT EXISTS horario VARCHAR(80);
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'programas_tipo_valido') THEN
        ALTER TABLE programas ADD CONSTRAINT programas_tipo_valido CHECK (tipo IN ('TECNICO', 'CURSO') AND unidad IN ('semestre', 'mes'));
    END IF;
    -- Jornada dominical (Curso de Belleza: días de semana y domingos)
    ALTER TABLE usuarios DROP CONSTRAINT IF EXISTS usuarios_jornada_valida;
    ALTER TABLE usuarios ADD CONSTRAINT usuarios_jornada_valida
        CHECK (jornada IS NULL OR jornada IN ('Mañana', 'Tarde', 'Sabatino', 'Nocturno', 'Dominical'));
END $$;
UPDATE programas SET duracion_meses = 18, unidad = 'semestre', modalidad = 'Teórico-práctica, etapa práctica incluida'
WHERE tipo = 'TECNICO' AND duracion_meses IS NULL;
INSERT INTO programas (nombre, resolucion, tipo, duracion_meses, unidad, modalidad, horario)
VALUES ('Curso de Belleza', NULL, 'CURSO', 10, 'mes', 'Teórico-práctica', 'Días de semana y domingos')
ON CONFLICT (nombre) DO NOTHING;

-- Malla: qué asignaturas tiene cada programa y en qué semestre (o mes). Una asignatura puede estar en varios
-- programas (CEPDECO las comparte: mismo docente y mismo grupo). Es la única fuente de "asignaturas de un programa";
-- la columna vieja asignaturas.programa_id ya no se usa (se conserva mientras la versión anterior siga en Render).
CREATE TABLE IF NOT EXISTS programa_asignaturas (
    programa_id INT NOT NULL REFERENCES programas(id) ON DELETE CASCADE,
    asignatura_id INT NOT NULL REFERENCES asignaturas(id) ON DELETE CASCADE,
    nivel SMALLINT NOT NULL CHECK (nivel BETWEEN 1 AND 24),
    PRIMARY KEY (programa_id, asignatura_id)
);
CREATE INDEX IF NOT EXISTS programa_asignaturas_asig_idx ON programa_asignaturas (asignatura_id);
INSERT INTO programa_asignaturas (programa_id, asignatura_id, nivel)
SELECT programa_id, id, 1 FROM asignaturas WHERE programa_id IS NOT NULL
ON CONFLICT DO NOTHING;
-- Las prácticas son de cada programa (aunque se llamen igual, cada programa hace las suyas).
DROP TABLE IF EXISTS malla_cepdeco;
CREATE TEMP TABLE malla_cepdeco (programa, nivel, asignatura) AS VALUES
    ('Asistente de Educación para la Primera Infancia', 1, 'Principios pedagógicos'),
    ('Asistente de Educación para la Primera Infancia', 1, 'Didáctica de la educación infantil'),
    ('Asistente de Educación para la Primera Infancia', 1, 'Técnicas de desarrollo motriz (papel y pintura)'),
    ('Asistente de Educación para la Primera Infancia', 1, 'Psicomotricidad'),
    ('Asistente de Educación para la Primera Infancia', 1, 'Familia y comunidad'),
    ('Asistente de Educación para la Primera Infancia', 2, 'Estrategias de enseñanza y aprendizaje'),
    ('Asistente de Educación para la Primera Infancia', 2, 'Estrategias de sensibilización en derecho infantil'),
    ('Asistente de Educación para la Primera Infancia', 2, 'Estimulación adecuada'),
    ('Asistente de Educación para la Primera Infancia', 2, 'Dimensiones del desarrollo del niño'),
    ('Asistente de Educación para la Primera Infancia', 2, 'Formulación lúdica'),
    ('Asistente de Educación para la Primera Infancia', 3, 'Prevención, atención de emergencias y nutrición infantil'),
    ('Asistente de Educación para la Primera Infancia', 3, 'Administración educativa'),
    ('Asistente de Educación para la Primera Infancia', 3, 'Prácticas 1 – Primera Infancia'),
    ('Asistente de Educación para la Primera Infancia', 3, 'Prácticas 2 – Primera Infancia'),
    ('Asistente de Educación para la Primera Infancia', 3, 'Prácticas 3 – Primera Infancia'),
    ('Auxiliar Administrativo', 1, 'Seguridad ocupacional'),
    ('Auxiliar Administrativo', 1, 'Informática 1 y 2'),
    ('Auxiliar Administrativo', 1, 'Técnicas del servicio al cliente'),
    ('Auxiliar Administrativo', 1, 'Procesos administrativos y dirección de talento humano'),
    ('Auxiliar Administrativo', 1, 'Legislación e introducción a la administración'),
    ('Auxiliar Administrativo', 2, 'Redacción de textos y ortografía'),
    ('Auxiliar Administrativo', 2, 'Inventario de materiales, equipos y elementos – Técnica de archivo'),
    ('Auxiliar Administrativo', 2, 'Estadística aplicada a la administración (nómina)'),
    ('Auxiliar Administrativo', 2, 'Etiqueta y protocolo'),
    ('Auxiliar Administrativo', 2, 'Investigación y mezcla de mercado'),
    ('Auxiliar Administrativo', 3, 'Cálculos mercantiles'),
    ('Auxiliar Administrativo', 3, 'Principios y fundamentos contables'),
    ('Auxiliar Administrativo', 3, 'Prácticas 1 – Auxiliar Administrativo'),
    ('Auxiliar Administrativo', 3, 'Prácticas 2 – Auxiliar Administrativo'),
    ('Auxiliar Administrativo', 3, 'Prácticas 3 – Auxiliar Administrativo'),
    ('Seguridad Ocupacional y Laboral', 1, 'Fundamentos de salud ocupacional'),
    ('Seguridad Ocupacional y Laboral', 1, 'Primeros auxilios'),
    ('Seguridad Ocupacional y Laboral', 1, 'Seguridad social y procesos industriales'),
    ('Seguridad Ocupacional y Laboral', 1, 'Medicina preventiva y del trabajo'),
    ('Seguridad Ocupacional y Laboral', 1, 'Enfermedades profesionales'),
    ('Seguridad Ocupacional y Laboral', 2, 'Tipos de riesgos físicos, químicos y mecánicos'),
    ('Seguridad Ocupacional y Laboral', 2, 'Diseño e implementación del programa SG-SST'),
    ('Seguridad Ocupacional y Laboral', 2, 'Planes de emergencia y trabajos de alto riesgo'),
    ('Seguridad Ocupacional y Laboral', 2, 'Generalidades de la higiene industrial'),
    ('Seguridad Ocupacional y Laboral', 2, 'Seguridad ocupacional I y II'),
    ('Seguridad Ocupacional y Laboral', 3, 'Estadística aplicada'),
    ('Seguridad Ocupacional y Laboral', 3, 'Inspección y matriz de riesgo'),
    ('Seguridad Ocupacional y Laboral', 3, 'Prácticas 1 – Seguridad Ocupacional'),
    ('Seguridad Ocupacional y Laboral', 3, 'Prácticas 2 – Seguridad Ocupacional'),
    ('Seguridad Ocupacional y Laboral', 3, 'Prácticas 3 – Seguridad Ocupacional'),
    ('Auxiliar en Enfermería', 1, 'Seguridad ocupacional'),
    ('Auxiliar en Enfermería', 1, 'Primeros auxilios'),
    ('Auxiliar en Enfermería', 1, 'Inspección microbiana'),
    ('Auxiliar en Enfermería', 1, 'Laboratorio clínico'),
    ('Auxiliar en Enfermería', 1, 'Atención prehospitalaria (APH)'),
    ('Auxiliar en Enfermería', 2, 'Administración de medicamentos'),
    ('Auxiliar en Enfermería', 2, 'Anatomía'),
    ('Auxiliar en Enfermería', 2, 'Atención y orientación'),
    ('Auxiliar en Enfermería', 2, 'Cuidado a la persona 1 y 2'),
    ('Auxiliar en Enfermería', 2, 'Respaldo a las actividades de diagnóstico individual'),
    ('Auxiliar en Enfermería', 3, 'Admisión al usuario en la red de servicio de salud'),
    ('Auxiliar en Enfermería', 3, 'Informática'),
    ('Auxiliar en Enfermería', 3, 'Práctica I – Enfermería'),
    ('Auxiliar en Enfermería', 3, 'Práctica II – Enfermería'),
    ('Auxiliar en Enfermería', 3, 'Práctica III – Enfermería'),
    ('Auxiliar en Servicios Farmacéuticos', 1, 'Seguridad ocupacional'),
    ('Auxiliar en Servicios Farmacéuticos', 1, 'Primeros auxilios'),
    ('Auxiliar en Servicios Farmacéuticos', 1, 'Inspección microbiana'),
    ('Auxiliar en Servicios Farmacéuticos', 1, 'Laboratorio clínico'),
    ('Auxiliar en Servicios Farmacéuticos', 1, 'Atención prehospitalaria (APH)'),
    ('Auxiliar en Servicios Farmacéuticos', 2, 'Administración de medicamentos'),
    ('Auxiliar en Servicios Farmacéuticos', 2, 'Cuidado a la persona 1 y 2'),
    ('Auxiliar en Servicios Farmacéuticos', 2, 'Farmacología I y II'),
    ('Auxiliar en Servicios Farmacéuticos', 2, 'Farmacología III'),
    ('Auxiliar en Servicios Farmacéuticos', 2, 'Recibir y despachar, atención y orientación'),
    ('Auxiliar en Servicios Farmacéuticos', 3, 'Dispensar medicamentos I y II'),
    ('Auxiliar en Servicios Farmacéuticos', 3, 'Informática'),
    ('Auxiliar en Servicios Farmacéuticos', 3, 'Prácticas I – Servicios Farmacéuticos'),
    ('Auxiliar en Servicios Farmacéuticos', 3, 'Prácticas II – Servicios Farmacéuticos'),
    ('Auxiliar en Servicios Farmacéuticos', 3, 'Prácticas III – Servicios Farmacéuticos'),
    ('Curso de Belleza', 1, 'Seguridad ocupacional'),
    ('Curso de Belleza', 2, 'Bioseguridad y limpieza facial'),
    ('Curso de Belleza', 3, 'Visagismo – cejas'),
    ('Curso de Belleza', 4, 'Pestañas'),
    ('Curso de Belleza', 5, 'Cabello I: tipos de cabello, cortes y enrulados'),
    ('Curso de Belleza', 6, 'Cabello II: tinturado básico, alisado de cabello y balayage'),
    ('Curso de Belleza', 7, 'Cabello III: rayitos, mechas y peinados'),
    ('Curso de Belleza', 8, 'Uñas tradicionales y semipermanentes'),
    ('Curso de Belleza', 9, 'Uñas acrílicas, press-on y polygel'),
    ('Curso de Belleza', 10, 'Depilación');
INSERT INTO asignaturas (nombre) SELECT DISTINCT asignatura FROM malla_cepdeco ON CONFLICT (nombre) DO NOTHING;
INSERT INTO programa_asignaturas (programa_id, asignatura_id, nivel)
SELECT p.id, a.id, m.nivel FROM malla_cepdeco m
JOIN programas p ON p.nombre = m.programa JOIN asignaturas a ON a.nombre = m.asignatura
ON CONFLICT (programa_id, asignatura_id) DO UPDATE SET nivel = EXCLUDED.nivel;
DROP TABLE malla_cepdeco;

-- Asistencia semanal por matrícula (formato GA - F006: Sem 1 a Sem 4)
CREATE TABLE IF NOT EXISTS asistencias (
    id SERIAL PRIMARY KEY,
    matricula_id INT NOT NULL REFERENCES matriculas(id) ON DELETE RESTRICT,
    semana SMALLINT NOT NULL CHECK (semana BETWEEN 1 AND 4),
    estado VARCHAR(10) NOT NULL CHECK (estado IN ('ASISTIO', 'FALTA', 'EXCUSA')),
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (matricula_id, semana)
);
CREATE INDEX IF NOT EXISTS asistencias_matricula_idx ON asistencias (matricula_id);
ALTER TABLE public.asistencias ENABLE ROW LEVEL SECURITY;

-- ---------- Endurecimiento de matrículas, periodos y auditoría ----------
ALTER TABLE matriculas ADD COLUMN IF NOT EXISTS estado VARCHAR(12) NOT NULL DEFAULT 'activa';
ALTER TABLE matriculas ADD COLUMN IF NOT EXISTS fecha_retiro TIMESTAMPTZ;
ALTER TABLE matriculas ADD COLUMN IF NOT EXISTS motivo_retiro VARCHAR(200);
DO $$
DECLARE fk_name TEXT;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'matriculas_estado_valido') THEN
        ALTER TABLE matriculas ADD CONSTRAINT matriculas_estado_valido CHECK (estado IN ('activa', 'retirada'));
    END IF;
    FOR fk_name IN
        SELECT c.conname FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f' AND t.relname = 'calificaciones' AND a.attname = 'matricula_id'
    LOOP
        EXECUTE format('ALTER TABLE calificaciones DROP CONSTRAINT %I', fk_name);
    END LOOP;
    ALTER TABLE calificaciones ADD CONSTRAINT calificaciones_matricula_id_fkey
        FOREIGN KEY (matricula_id) REFERENCES matriculas(id) ON DELETE RESTRICT;
    FOR fk_name IN
        SELECT c.conname FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'f' AND t.relname = 'asistencias' AND a.attname = 'matricula_id'
    LOOP
        EXECUTE format('ALTER TABLE asistencias DROP CONSTRAINT %I', fk_name);
    END LOOP;
    ALTER TABLE asistencias ADD CONSTRAINT asistencias_matricula_id_fkey
        FOREIGN KEY (matricula_id) REFERENCES matriculas(id) ON DELETE RESTRICT;
END $$;
CREATE INDEX IF NOT EXISTS matriculas_activas_est_periodo_idx ON matriculas (estudiante_id, periodo) WHERE estado = 'activa';
CREATE INDEX IF NOT EXISTS matriculas_activas_asig_idx ON matriculas (asignatura_id) WHERE estado = 'activa';

CREATE TABLE IF NOT EXISTS periodos (
    codigo VARCHAR(7) PRIMARY KEY CHECK (codigo ~ '^[0-9]{4}-[AB]$'),
    estado VARCHAR(10) NOT NULL DEFAULT 'abierto' CHECK (estado IN ('abierto', 'cerrado')),
    creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cerrado_en TIMESTAMPTZ
);
DO $$
DECLARE v_actual VARCHAR(7);
BEGIN
    v_actual := TO_CHAR(NOW() AT TIME ZONE 'America/Bogota', 'YYYY') ||
        CASE WHEN EXTRACT(MONTH FROM NOW() AT TIME ZONE 'America/Bogota') <= 6 THEN '-A' ELSE '-B' END;
    INSERT INTO periodos (codigo, estado, cerrado_en)
    SELECT DISTINCT m.periodo,
           CASE WHEN m.periodo >= v_actual THEN 'abierto' ELSE 'cerrado' END,
           CASE WHEN m.periodo < v_actual THEN NOW() ELSE NULL END
    FROM matriculas m
    ON CONFLICT (codigo) DO NOTHING;
    INSERT INTO periodos (codigo, estado, cerrado_en)
    VALUES (v_actual, 'abierto', NULL)
    ON CONFLICT (codigo) DO UPDATE SET estado = 'abierto', cerrado_en = NULL;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'matriculas_periodo_fkey') THEN
        ALTER TABLE matriculas
            ADD CONSTRAINT matriculas_periodo_fkey
            FOREIGN KEY (periodo) REFERENCES periodos(codigo) ON UPDATE CASCADE ON DELETE RESTRICT;
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS auditoria_matriculas (
    id BIGSERIAL PRIMARY KEY,
    usuario_id INT REFERENCES usuarios(id) ON DELETE SET NULL,
    accion VARCHAR(30) NOT NULL CHECK (accion IN (
        'matriculada', 'reactivada', 'retirada', 'eliminada',
        'cambio_programa', 'periodo_creado', 'periodo_abierto', 'periodo_cerrado'
    )),
    matricula_id INT REFERENCES matriculas(id) ON DELETE SET NULL,
    estudiante_id INT REFERENCES usuarios(id) ON DELETE SET NULL,
    asignatura_id INT REFERENCES asignaturas(id) ON DELETE SET NULL,
    periodo VARCHAR(7),
    motivo VARCHAR(200),
    snapshot JSONB,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS auditoria_matriculas_est_idx ON auditoria_matriculas (estudiante_id, creado_en DESC);
CREATE INDEX IF NOT EXISTS auditoria_matriculas_mat_idx ON auditoria_matriculas (matricula_id);
CREATE INDEX IF NOT EXISTS auditoria_matriculas_per_idx ON auditoria_matriculas (periodo);

-- ---------- Seguridad: cerrar la API pública de Supabase ----------
-- El portal entra solo por el servidor (rol postgres, dueño de las tablas, que no se ve afectado por RLS).
-- Con RLS activo y SIN políticas, los roles públicos de Supabase (anon / authenticated) no pueden leer ni escribir nada.
DO $$
DECLARE t TEXT;
BEGIN
    FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t);
    END LOOP;
END $$;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated;
-- Tablas que se creen en el futuro tampoco quedan abiertas a esos roles
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

-- ---------- Rendimiento: índices para las búsquedas más frecuentes ----------
CREATE INDEX IF NOT EXISTS matriculas_asignatura_idx ON matriculas (asignatura_id);   -- estudiantes de una asignatura (docente)
CREATE INDEX IF NOT EXISTS transacciones_usuario_idx ON transacciones (usuario_id);   -- pagos de un estudiante
CREATE INDEX IF NOT EXISTS certificados_usuario_idx ON certificados (usuario_id);     -- certificados de un estudiante
CREATE INDEX IF NOT EXISTS asignaturas_docente_idx ON asignaturas (docente_id);       -- asignaturas de un docente
CREATE INDEX IF NOT EXISTS asignaturas_programa_idx ON asignaturas (programa_id);     -- asignaturas de un curso
CREATE INDEX IF NOT EXISTS usuarios_programa_idx ON usuarios (programa_id);           -- estudiantes de un curso
CREATE INDEX IF NOT EXISTS usuarios_username_lower_idx ON usuarios (LOWER(username)); -- login sin distinguir mayúsculas
CREATE INDEX IF NOT EXISTS usuarios_rol_idx ON usuarios (rol_id);
CREATE INDEX IF NOT EXISTS transacciones_registrado_por_idx ON transacciones (registrado_por);
CREATE INDEX IF NOT EXISTS abonos_matricula_registrado_por_idx ON abonos_matricula (registrado_por);
