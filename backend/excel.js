// Plantillas Excel (descargar / cargar) para notas del docente y carga masiva de usuarios.
// Solo se leen valores de celdas: las fórmulas se toman por su resultado y nunca se ejecutan.
const ExcelJS = require('exceljs');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const MAX_FILAS = 1000;
const AZUL = 'FF1D3A8A';
const TIPOS_DOCUMENTO = ['CC', 'TI', 'CE', 'PPT', 'PA', 'RC'];
const RUTA_PLANTILLA_GAF006 = path.join(__dirname, 'templates', 'PLANILLA.xlsx');

// Valor de una celda como texto limpio (números, fechas, texto enriquecido, fórmulas, hipervínculos)
function texto(v) {
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if (typeof v === 'object') {
        if ('result' in v) return texto(v.result);
        if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('').trim();
        if ('text' in v) return texto(v.text);
        return '';
    }
    return String(v).trim();
}

// Nota con punto o coma. Acepta escala 0.0-5.0 y escala GA-F006 de 10 a 50 (ej. 35 -> 3.5); '' = sin cambio; NaN = inválida
function nota(v) {
    const t = texto(v).replace(',', '.');
    if (!t) return null;
    const n = Number(t);
    if (!Number.isFinite(n)) return NaN;
    if (n >= 0 && n <= 5) return Math.round(n * 100) / 100;
    if (n >= 10 && n <= 50) return Math.round((n / 10) * 100) / 100;
    return NaN;
}

const sinTildes = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const limpiarDoc = (v) => texto(v).replace(/\.0+$/, '').replace(/[.\s-]/g, '').toUpperCase();
const normNombre = (v) => sinTildes(texto(v)).replace(/\s+/g, ' ').trim().toUpperCase();

const ASISTENCIA_A_COD = { ASISTIO: 'A', FALTA: 'F', EXCUSA: 'E' };
function normalizarAsistencia(v) {
    const t = sinTildes(texto(v)).replace(/\s+/g, ' ').trim().toUpperCase();
    if (!t) return null;
    if (['A', 'ASISTIO', 'X', 'P', 'S', 'SI', '1', '✓', '✔'].includes(t)) return 'ASISTIO';
    if (['F', 'FALTA', 'N', 'NO', '0', 'I', 'INASISTENCIA'].includes(t)) return 'FALTA';
    if (['E', 'EXCUSA', 'EX', 'J'].includes(t)) return 'EXCUSA';
    return NaN;
}

// Un .xlsx es un zip. Antes de abrirlo se descomprime cada parte con tope de bytes, para que un archivo
// pequeño "inflado" (bomba zip) no llene la memoria del servidor. Las plantillas reales pesan menos de 1 MB.
const MAX_DESCOMPRIMIDO = 30 * 1024 * 1024;
const MAX_PARTES = 300;
function revisarZip(buf) {
    const malo = () => { const e = new Error('El archivo es demasiado grande o no es un Excel válido (.xlsx). Descarga la plantilla y úsala tal cual.'); e.status = 400; return e; };
    if (!Buffer.isBuffer(buf) || buf.length < 22) throw malo();
    let fin = -1; // registro "End of central directory" (firma 0x06054b50), al final del archivo
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { fin = i; break; }
    if (fin < 0) throw malo();
    const partes = buf.readUInt16LE(fin + 10);
    let p = buf.readUInt32LE(fin + 16);
    if (partes > MAX_PARTES) throw malo();
    let total = 0;
    for (let k = 0; k < partes; k++) {
        if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw malo();
        const metodo = buf.readUInt16LE(p + 10);
        const comprimido = buf.readUInt32LE(p + 20);
        const local = buf.readUInt32LE(p + 42);
        p += 46 + buf.readUInt16LE(p + 28) + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
        if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw malo();
        const inicio = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const datos = buf.subarray(inicio, inicio + comprimido);
        if (datos.length !== comprimido) throw malo();
        const resta = MAX_DESCOMPRIMIDO - total;
        if (metodo === 0) total += comprimido;
        else if (metodo === 8) {
            try { total += zlib.inflateRawSync(datos, { maxOutputLength: resta + 1 }).length; } catch { throw malo(); }
        } else throw malo();
        if (total > MAX_DESCOMPRIMIDO) throw malo();
    }
}

function parsearCsv(textoCsv) {
    const limpio = textoCsv.replace(/^\uFEFF/, '');
    const primeraLinea = limpio.split(/\r?\n/, 1)[0] || '';
    const sep = (primeraLinea.match(/;/g) || []).length > (primeraLinea.match(/,/g) || []).length ? ';' : ',';
    const filas = [];
    let fila = [], campo = '', enComillas = false;
    for (let i = 0; i < limpio.length; i++) {
        const ch = limpio[i];
        if (enComillas) {
            if (ch === '"' && limpio[i + 1] === '"') { campo += '"'; i++; }
            else if (ch === '"') enComillas = false;
            else campo += ch;
        } else if (ch === '"') {
            enComillas = true;
        } else if (ch === sep) {
            fila.push(campo);
            campo = '';
        } else if (ch === '\r' || ch === '\n') {
            if (ch === '\r' && limpio[i + 1] === '\n') i++;
            fila.push(campo);
            filas.push(fila);
            fila = [];
            campo = '';
        } else {
            campo += ch;
        }
    }
    if (campo.length || fila.length) { fila.push(campo); filas.push(fila); }
    return filas;
}

async function leer(buffer, permitirOtrosFormatos = false) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
        const e = new Error('El archivo está vacío.');
        e.status = 400;
        throw e;
    }
    const esZip = buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b;
    const esXlsBinario = buffer.length >= 4 && buffer[0] === 0xd0 && buffer[1] === 0xcf && buffer[2] === 0x11 && buffer[3] === 0xe0;

    if (permitirOtrosFormatos && esXlsBinario) {
        let XLSX;
        try { XLSX = require('xlsx'); } catch {
            const e = new Error('El lector de archivos .xls antiguos no está instalado en el servidor. Guarda la planilla como .xlsx e inténtalo de nuevo.');
            e.status = 400;
            throw e;
        }
        try {
            const libro = XLSX.read(buffer, { type: 'buffer' });
            const wb = new ExcelJS.Workbook();
            libro.SheetNames.forEach((nombre) => {
                const ws = wb.addWorksheet(nombre);
                const filas = XLSX.utils.sheet_to_json(libro.Sheets[nombre], { header: 1, raw: true, defval: '' });
                filas.forEach((vals, idx) => { ws.getRow(idx + 1).values = vals; });
            });
            return wb;
        } catch {
            const e = new Error('No se pudo leer el archivo .xls. Verifica que no esté dañado o guárdalo como .xlsx.');
            e.status = 400;
            throw e;
        }
    }

    if (permitirOtrosFormatos && !esZip) {
        if (buffer.length > 2 * 1024 * 1024) {
            const e = new Error('El archivo CSV es demasiado grande.');
            e.status = 400;
            throw e;
        }
        const utf8 = buffer.toString('utf8');
        const txt = utf8.includes('\uFFFD') ? buffer.toString('latin1') : utf8;
        const filas = parsearCsv(txt);
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Planilla');
        filas.forEach((vals, idx) => { ws.getRow(idx + 1).values = vals; });
        return wb;
    }

    revisarZip(buffer);
    const wb = new ExcelJS.Workbook();
    try {
        await wb.xlsx.load(buffer);
    } catch {
        const e = new Error('El archivo no es un Excel válido (.xlsx). Descarga la plantilla y úsala tal cual.');
        e.status = 400;
        throw e;
    }
    return wb;
}

async function enviar(res, wb, nombre) {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${nombre}"`);
    await wb.xlsx.write(res);
    res.end();
}

function encabezado(ws, fila, titulos, anchos) {
    const r = ws.getRow(fila);
    titulos.forEach((t, i) => {
        const c = r.getCell(i + 1);
        c.value = t;
        c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AZUL } };
        c.alignment = { vertical: 'middle', wrapText: true };
    });
    r.height = 30;
    anchos.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
}

// ---------- Notas y asistencia del docente sobre plantilla maestra real (PLANILLA.xlsx · GA - F006) ----------
const NOTAS_FILA_LEGACY = 5;
const GAF006_FILA_INICIO = 21;
const MERGES_BLOQUE_VERTICAL = ['A', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'R', 'S', 'T', 'U', 'V', 'W'];

function detectarBloquesBase(ws) {
    const merges = new Set(Object.values(ws._merges || {}).map((x) => x.range));
    let bloques = 0;
    while (merges.has(`A${GAF006_FILA_INICIO + bloques * 2}:A${GAF006_FILA_INICIO + bloques * 2 + 1}`)) bloques++;
    const finBase = GAF006_FILA_INICIO + bloques * 2;
    let filaFirma = null;
    for (let f = finBase; f <= Math.min(ws.rowCount, finBase + 25); f++) {
        if (/^FIRMA\b/i.test(texto(ws.getRow(f).getCell('F').value))) { filaFirma = f; break; }
    }
    return { filasBase: Math.max(bloques, 1), filaFirma };
}

function clonarEstiloFila(ws, origenIdx, destinoIdx, maxCol = 23) {
    const src = ws.getRow(origenIdx);
    const dst = ws.getRow(destinoIdx);
    if (src.height) dst.height = src.height;
    for (let c = 1; c <= maxCol; c++) {
        const sc = src.getCell(c);
        const dc = dst.getCell(c);
        dc.style = sc.style ? JSON.parse(JSON.stringify(sc.style)) : {};
        dc.value = null;
    }
}

function clonarBloqueEstudiante(ws, filaBase1, filaBase2, filaDest) {
    const filaDest2 = filaDest + 1;
    clonarEstiloFila(ws, filaBase1, filaDest);
    clonarEstiloFila(ws, filaBase2, filaDest2);
    MERGES_BLOQUE_VERTICAL.forEach((col) => ws.mergeCells(`${col}${filaDest}:${col}${filaDest2}`));
    ws.mergeCells(`B${filaDest2}:C${filaDest2}`);
}

function rellenarEstudianteGAF006(ws, idx, s, fila) {
    const r = ws.getRow(fila);
    r.getCell('A').value = idx + 1;
    r.getCell('E').numFmt = '@';
    r.getCell('E').value = s ? (s.documento || '') : null;
    r.getCell('F').value = s ? s.nombre : null;

    ['G', 'H', 'I', 'J'].forEach((col, sem) => {
        r.getCell(col).value = s && s.asistencias && s.asistencias[sem] ? (ASISTENCIA_A_COD[s.asistencias[sem]] || null) : null;
    });
    ['K', 'L', 'M', 'N', 'O', 'P'].forEach((col) => { r.getCell(col).value = null; });
    ['R', 'S', 'T'].forEach((col, c) => {
        const val = s && s.notas && s.notas[c] !== null && s.notas[c] !== undefined ? Number(s.notas[c]) : null;
        r.getCell(col).value = val;
    });
    if (s) {
        r.getCell('W').value = {
            formula: `IF(COUNT(R${fila},S${fila},T${fila})=3,ROUND(R${fila}*0.3+S${fila}*0.3+T${fila}*0.4,2),"")`,
            result: s.completa ? s.acumulado : undefined
        };
    } else {
        r.getCell('W').value = null;
    }
}

// Abre directamente backend/templates/PLANILLA.xlsx (nunca construye un Excel desde cero) y rellena solo los datos.
async function plantillaNotas(asignatura, estudiantes) {
    if (!fs.existsSync(RUTA_PLANTILLA_GAF006)) {
        const e = new Error('No se encontró la plantilla maestra backend/templates/PLANILLA.xlsx.');
        e.status = 500;
        throw e;
    }
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(RUTA_PLANTILLA_GAF006);
    const ws = wb.worksheets[0];

    // Metadatos del encabezado (conservando estilos, merges y logo intactos)
    ws.getCell('E4').value = asignatura.curso || '';
    ws.getCell('O4').value = asignatura.docente || '';
    ws.getCell('E6').value = asignatura.jornada || '';
    ws.getCell('O6').value = asignatura.fechaInicial || '';
    ws.getCell('T6').value = asignatura.fechaFinal || '';
    ws.getCell('E8').value = asignatura.semestre || '';
    ws.getCell('E10').value = asignatura.nombre || '';
    ws.getCell('E12').value = asignatura.periodo || '';

    // Detecta automáticamente cuántos bloques de 2 filas trae PLANILLA.xlsx (ej. 43) y dónde está FIRMA (si existe)
    const { filasBase, filaFirma } = detectarBloquesBase(ws);
    const totalBloques = Math.max(estudiantes.length, filasBase);
    if (totalBloques > filasBase) {
        let firmaAltura, firmaTexto, firmaEstilo;
        if (filaFirma) {
            const firmaRow = ws.getRow(filaFirma);
            firmaAltura = firmaRow.height;
            const firmaCelda = firmaRow.getCell('F');
            firmaTexto = firmaCelda.value || 'FIRMA';
            firmaEstilo = firmaCelda.style ? JSON.parse(JSON.stringify(firmaCelda.style)) : {};
            for (let f = GAF006_FILA_INICIO + filasBase * 2; f <= filaFirma + 2; f++) {
                const row = ws.getRow(f);
                for (let c = 1; c <= 23; c++) row.getCell(c).value = null;
            }
        }

        const filaBase1 = GAF006_FILA_INICIO + (filasBase - 1) * 2;
        const filaBase2 = filaBase1 + 1;
        for (let i = filasBase; i < totalBloques; i++) {
            clonarBloqueEstudiante(ws, filaBase1, filaBase2, GAF006_FILA_INICIO + i * 2);
        }

        if (filaFirma) {
            const nuevaFilaFirma = GAF006_FILA_INICIO + totalBloques * 2 + 2;
            const nuevaRow = ws.getRow(nuevaFilaFirma);
            if (firmaAltura) nuevaRow.height = firmaAltura;
            nuevaRow.getCell('F').style = firmaEstilo;
            nuevaRow.getCell('F').value = firmaTexto;
        }
    }

    for (let i = 0; i < totalBloques; i++) {
        rellenarEstudianteGAF006(ws, i, estudiantes[i] || null, GAF006_FILA_INICIO + i * 2);
    }

    return wb;
}

function detectarEncabezadoGAF006(ws) {
    const limite = Math.min(ws.rowCount, 45);
    for (let f = 1; f <= limite; f++) {
        const r = ws.getRow(f);
        const cols = {};
        const eviNotas = [];
        for (let c = 1; c <= Math.min(r.cellCount || 30, 35); c++) {
            const t = sinTildes(texto(r.getCell(c).value)).replace(/\s+/g, ' ').trim().toUpperCase();
            if (!t) continue;
            if (t === 'N° SEM' || t === 'Nº SEM' || t === 'NO SEM') cols.numSem = c;
            else if (t === 'N° DOC' || t === 'NO DOC' || t === 'Nº DOC' || t === 'DOCUMENTO') cols.doc = c;
            else if (t === 'NOMBRE' || t === 'ESTUDIANTE') cols.nombre = c;
            else if (/^SEM\s*1$/.test(t)) cols.sem1 = c;
            else if (/^SEM\s*2$/.test(t)) cols.sem2 = c;
            else if (/^SEM\s*3$/.test(t)) cols.sem3 = c;
            else if (/^SEM\s*4$/.test(t)) cols.sem4 = c;
            else if (t === 'NOTA') eviNotas.push(c);
            else if (t === 'N1' || t.startsWith('CORTE 1')) cols.n1 = c;
            else if (t === 'N2' || t.startsWith('CORTE 2')) cols.n2 = c;
            else if (t === 'N3' || t.startsWith('CORTE 3')) cols.n3 = c;
            else if (t === 'DEF' || t === 'DEFINITIVA') cols.def = c;
        }
        if (cols.nombre && (cols.n1 || cols.sem1 || cols.doc)) {
            cols.eviNotas = eviNotas.filter((c) => !cols.n1 || c < cols.n1).slice(0, 3);
            return { filaEnc: f, cols };
        }
    }
    return null;
}

function crearBuscadorEstudiante(estudiantesValidos, mapaFilas) {
    const porId = new Map();
    const porDoc = new Map();
    const porNombre = new Map();
    const nombresRepetidos = new Set();
    estudiantesValidos.forEach((s) => {
        porId.set(Number(s.matricula_id), s);
        const doc = limpiarDoc(s.documento);
        if (doc) porDoc.set(doc, s);
        const nom = normNombre(s.nombre);
        if (nom) {
            if (porNombre.has(nom)) nombresRepetidos.add(nom);
            else porNombre.set(nom, s);
        }
    });
    return (fila, docRaw, nombreRaw) => {
        const mappedId = mapaFilas.get(fila);
        if (mappedId && porId.has(mappedId)) return { est: porId.get(mappedId) };
        const doc = limpiarDoc(docRaw);
        if (doc && porDoc.has(doc)) return { est: porDoc.get(doc) };
        const nom = normNombre(nombreRaw);
        if (nom && porNombre.has(nom) && !nombresRepetidos.has(nom)) return { est: porNombre.get(nom) };
        if (nom && nombresRepetidos.has(nom)) return { error: `hay varios estudiantes con el nombre "${texto(nombreRaw)}"; identifica la fila por documento.` };
        return { est: null };
    };
}

function leerPlanillaGAF006(ws, info, estudiantesValidos, mapaFilas) {
    const { filaEnc, cols } = info;
    const buscar = crearBuscadorEstudiante(estudiantesValidos, mapaFilas);
    const notas = [];
    const asistencias = [];
    const errores = [];
    const vistos = new Set();
    let uso0a5 = false, uso10a50 = false;
    const ultima = Math.min(ws.rowCount, filaEnc + MAX_FILAS);
    const semCols = [cols.sem1, cols.sem2, cols.sem3, cols.sem4];
    const corteCols = [cols.n1, cols.n2, cols.n3];

    for (let f = filaEnc + 1; f <= ultima; f++) {
        const r = ws.getRow(f);
        const celNom = cols.nombre ? r.getCell(cols.nombre) : null;
        const celDoc = cols.doc ? r.getCell(cols.doc) : null;
        // En bloques combinados de 2 filas (21:22, 23:24...), ignorar la segunda fila esclava del merge
        if ((celNom && celNom.isMerged && celNom.master !== celNom) || (celDoc && celDoc.isMerged && celDoc.master !== celDoc)) continue;
        const docRaw = celDoc ? celDoc.value : '';
        const nomRaw = celNom ? celNom.value : '';
        const nomTxt = texto(nomRaw);
        if (/^FIRMA\b/i.test(nomTxt)) break;

        const semVals = semCols.map((c) => (c ? r.getCell(c).value : null));
        const corteVals = corteCols.map((c) => (c ? r.getCell(c).value : null));
        const eviVals = (cols.eviNotas || []).map((c) => r.getCell(c).value);
        const hayAsist = semVals.some((v) => texto(v) !== '');
        const hayCortes = corteVals.some((v) => texto(v) !== '');
        const hayEvi = eviVals.length === 3 && eviVals.some((v) => texto(v) !== '');

        if (!limpiarDoc(docRaw) && !nomTxt && !hayAsist && !hayCortes && !hayEvi) continue;
        if (!limpiarDoc(docRaw) && !nomTxt) {
            if (hayAsist || hayCortes) errores.push(`Fila ${f}: tiene notas o asistencia pero no tiene Nº Doc ni NOMBRE.`);
            continue;
        }

        const resBusq = buscar(f, docRaw, nomRaw);
        const quien = nomTxt || texto(docRaw) || `fila ${f}`;
        if (resBusq.error) { errores.push(`Fila ${f} (${quien}): ${resBusq.error}`); continue; }
        if (!resBusq.est) {
            if (hayAsist || hayCortes || hayEvi) errores.push(`Fila ${f} (${quien}): el estudiante no está matriculado en esta asignatura.`);
            continue;
        }
        const id = Number(resBusq.est.matricula_id);
        if (vistos.has(id)) { errores.push(`Fila ${f} (${quien}): el estudiante aparece repetido.`); continue; }
        vistos.add(id);

        semVals.forEach((v, idx) => {
            if (!semCols[idx]) return;
            const est = normalizarAsistencia(v);
            if (est === null) return;
            if (Number.isNaN(est)) errores.push(`Fila ${f} (${quien}): asistencia de Sem ${idx + 1} inválida (usa A, F o E).`);
            else asistencias.push({ matricula_id: id, semana: idx + 1, estado: est });
        });

        const fuenteNotas = hayCortes ? corteVals : (hayEvi ? eviVals : corteVals);
        fuenteNotas.forEach((v, idx) => {
            if (!corteCols[idx] && !hayEvi) return;
            const n = nota(v);
            if (n === null) return;
            if (Number.isNaN(n)) errores.push(`Fila ${f} (${quien}): la nota N${idx + 1} debe estar entre 0.0 y 5.0 o entre 10 y 50.`);
            else {
                const rawNum = Number(texto(v).replace(',', '.'));
                if (rawNum >= 10) uso10a50 = true; else uso0a5 = true;
                notas.push({ matricula_id: id, corte: idx + 1, nota: n });
            }
        });
    }
    const escala = uso10a50 && uso0a5 ? 'mixta (0.0–5.0 y 10–50)' : uso10a50 ? '10–50 (convertida a 0.0–5.0)' : uso0a5 ? '0.0–5.0' : null;
    return { notas, asistencias, errores, formato: 'GA-F006', escala };
}

// Devuelve { notas, asistencias, errores, formato }; acepta tanto Planilla GA-F006 como la hoja legacy "Notas"
function leerNotas(wb, asignaturaId, estudiantesValidos) {
    const meta = wb.getWorksheet('_cepdeco');
    if (meta && Number(texto(meta.getCell('B1').value)) !== Number(asignaturaId)) {
        return { notas: [], asistencias: [], errores: ['Esta planilla es de otra asignatura. Selecciona la asignatura correcta o descarga su plantilla.'] };
    }
    const mapaFilas = new Map();
    if (meta) {
        for (let r = 3; r <= meta.rowCount; r++) {
            const par = texto(meta.getCell(`A${r}`).value);
            const [filaStr, idStr] = par.split(':');
            if (filaStr && idStr) mapaFilas.set(parseInt(filaStr, 10), parseInt(idStr, 10));
        }
    }

    const wsGA = wb.worksheets.find((w) => !w.name.startsWith('_') && w.name !== 'Notas' && detectarEncabezadoGAF006(w));
    if (wsGA) {
        const info = detectarEncabezadoGAF006(wsGA);
        if (info) return leerPlanillaGAF006(wsGA, info, estudiantesValidos, mapaFilas);
    }

    // Compatibilidad con la plantilla anterior ("Notas")
    const ws = wb.getWorksheet('Notas');
    if (!ws) {
        return { notas: [], asistencias: [], errores: ['El archivo no coincide con la plantilla GA – F006 ni con "Notas". Descarga la plantilla de esta asignatura.'] };
    }
    const idsValidos = new Set(estudiantesValidos.map((s) => Number(s.matricula_id)));
    const notas = [];
    const errores = [];
    const vistos = new Set();
    const ultima = Math.min(ws.rowCount, NOTAS_FILA_LEGACY + MAX_FILAS);
    for (let f = NOTAS_FILA_LEGACY + 1; f <= ultima; f++) {
        const r = ws.getRow(f);
        const id = parseInt(texto(r.getCell(1).value), 10);
        if (!id) continue;
        const quien = texto(r.getCell(2).value) || `ID ${id}`;
        if (!idsValidos.has(id)) { errores.push(`Fila ${f} (${quien}): el estudiante no está matriculado en esta asignatura.`); continue; }
        if (vistos.has(id)) { errores.push(`Fila ${f} (${quien}): el estudiante aparece repetido.`); continue; }
        vistos.add(id);
        for (let corte = 1; corte <= 3; corte++) {
            const n = nota(r.getCell(4 + corte).value);
            if (n === null) continue;
            if (Number.isNaN(n)) errores.push(`Fila ${f} (${quien}): la nota del corte ${corte} debe estar entre 0.0 y 5.0.`);
            else notas.push({ matricula_id: id, corte, nota: n });
        }
    }
    return { notas, asistencias: [], errores, formato: 'Notas' };
}

// ---------- Usuarios (administración) ----------
const COLUMNAS_USUARIOS = [
    ['Usuario *', 18], ['Nombre completo *', 32], ['Correo *', 30], ['Rol *', 15], ['Tipo documento', 14],
    ['Documento', 16], ['Teléfono', 16], ['Programa (solo estudiantes)', 44], ['Matricular en periodo (ej. 2026-B)', 20],
    ['Clave temporal (vacía = se genera)', 22]
];

// Sin filas = plantilla vacía para crear; con filas = exportación de los usuarios actuales (mismo formato)
function plantillaUsuarios(roles, programas, filas = []) {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Portal Académico CEPDECO';
    const ws = wb.addWorksheet('Usuarios', { views: [{ state: 'frozen', ySplit: 1 }] });
    encabezado(ws, 1, COLUMNAS_USUARIOS.map((c) => c[0]), COLUMNAS_USUARIOS.map((c) => c[1]));
    filas.forEach((u, i) => {
        ws.getRow(i + 2).values = [u.username, u.nombre_completo, u.email, u.rol, u.tipo_documento || '', u.documento || '', u.telefono || '', u.programa || '', '', ''];
    });

    const listas = wb.addWorksheet('Listas', { state: 'hidden' });
    listas.getColumn(1).values = ['Rol', ...roles];
    listas.getColumn(2).values = ['Tipo documento', ...TIPOS_DOCUMENTO];
    listas.getColumn(3).values = ['Programa', ...programas];
    const lista = (col, n) => ({ type: 'list', allowBlank: true, formulae: [`Listas!$${col}$2:$${col}$${n + 1}`] });
    for (let f = 2; f <= MAX_FILAS + 1; f++) {
        const r = ws.getRow(f);
        r.getCell(4).dataValidation = lista('A', roles.length);
        r.getCell(5).dataValidation = lista('B', TIPOS_DOCUMENTO.length);
        r.getCell(8).dataValidation = lista('C', programas.length);
        r.getCell(6).numFmt = '@'; // documento y teléfono como texto (no pierden ceros ni se vuelven 1E+10)
        r.getCell(7).numFmt = '@';
    }

    const ins = wb.addWorksheet('Instrucciones');
    ins.getColumn(1).width = 110;
    [
        'CEPDECO · Carga masiva de usuarios',
        '',
        '1. Llena una fila por persona en la hoja "Usuarios". Las columnas con * son obligatorias.',
        '2. Usuario: letras, números, punto, guion o guion bajo (3 a 40 caracteres). No puede repetirse.',
        `3. Rol, Tipo documento y Programa tienen lista desplegable. Tipos: ${TIPOS_DOCUMENTO.join(', ')}.`,
        '4. Programa y Periodo solo aplican a estudiantes. Si pones periodo, se matricula en las asignaturas del primer semestre (o primer mes) del programa.',
        '5. Clave temporal (solo usuarios nuevos): si la dejas vacía, el portal genera una. Todos deben cambiarla en su primer ingreso.',
        '6. Si el usuario YA EXISTE, se actualizan su nombre, correo, documento, teléfono y programa. El rol y la clave no se cambian desde Excel.',
        '7. En un usuario existente, una celda vacía en Documento, Teléfono o Programa deja el dato como está.',
        '8. Sube el archivo en Administración > Usuarios > Cargar Excel. Verás qué se crea y qué cambia; nada se guarda hasta que confirmes.',
        '9. Este archivo tiene datos personales: guárdalo en un lugar seguro y bórralo cuando ya no lo necesites.'
    ].forEach((t, i) => { const c = ins.getCell(i + 1, 1); c.value = t; if (i === 0) c.font = { bold: true, size: 14, color: { argb: AZUL } }; });
    return wb;
}

// Filas crudas de la hoja Usuarios (sin validar contra la base)
function leerUsuarios(wb) {
    const ws = wb.getWorksheet('Usuarios');
    if (!ws) return { filas: [], error: 'El archivo no tiene la hoja "Usuarios". Descarga la plantilla y úsala tal cual.' };
    const filas = [];
    for (let f = 2; f <= ws.rowCount; f++) {
        const r = ws.getRow(f);
        const v = Array.from({ length: COLUMNAS_USUARIOS.length }, (_, i) => texto(r.getCell(i + 1).value));
        if (v.every((x) => !x)) continue;
        if (filas.length >= MAX_FILAS) return { filas, error: `Máximo ${MAX_FILAS} usuarios por archivo.` };
        const [username, nombre, email, rol, tipo, documento, telefono, programa, periodo, clave] = v;
        filas.push({ fila: f, username, nombre, email, rol, tipo_documento: tipo.toUpperCase(), documento, telefono, programa, periodo: periodo.toUpperCase(), clave });
    }
    return { filas };
}

// ---------- Cursos, asignaturas y matrículas (administración) ----------
const COL_ASIG = [['ID (no cambiar)', 10], ['Asignatura *', 36], ['Curso', 46], ['Docente (usuario)', 20], ['Docente (nombre, informativo)', 30], ['Estudiantes (informativo)', 14]];
const COL_MAT = [['Estudiante (usuario) *', 22], ['Estudiante (nombre, informativo)', 32], ['Documento (informativo)', 16], ['Asignatura *', 36], ['Curso (informativo)', 40], ['Docente (informativo)', 28], ['Periodo (ej. 2026-B)', 14]];

function plantillaAcademico({ asignaturas, matriculas, cursos, docentes }) {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Portal Académico CEPDECO';
    const gris = { color: { argb: 'FF5F6A79' } };

    const wa = wb.addWorksheet('Asignaturas', { views: [{ state: 'frozen', ySplit: 1 }] });
    encabezado(wa, 1, COL_ASIG.map((c) => c[0]), COL_ASIG.map((c) => c[1]));
    asignaturas.forEach((a, i) => {
        const r = wa.getRow(i + 2);
        r.values = [a.id, a.nombre, a.curso || '', a.docente_usuario || '', a.docente || '', a.estudiantes];
        [1, 5, 6].forEach((c) => { r.getCell(c).font = gris; });
    });

    const wm = wb.addWorksheet('Matrículas', { views: [{ state: 'frozen', ySplit: 1 }] });
    encabezado(wm, 1, COL_MAT.map((c) => c[0]), COL_MAT.map((c) => c[1]));
    matriculas.forEach((m, i) => {
        const r = wm.getRow(i + 2);
        r.values = [m.usuario, m.estudiante, m.documento || '', m.asignatura, m.curso || '', m.docente || '', m.periodo];
        [2, 3, 5, 6].forEach((c) => { r.getCell(c).font = gris; });
    });
    wm.autoFilter = { from: 'A1', to: 'G1' };
    wa.autoFilter = { from: 'A1', to: 'F1' };

    const listas = wb.addWorksheet('Listas', { state: 'hidden' });
    listas.getColumn(1).values = ['Curso', ...cursos];
    listas.getColumn(2).values = ['Docente', ...docentes];
    listas.getColumn(3).values = ['Asignatura', ...asignaturas.map((a) => a.nombre)];
    const lista = (col, n) => ({ type: 'list', allowBlank: true, showErrorMessage: false, formulae: [`Listas!$${col}$2:$${col}$${Math.max(n, 1) + 1}`] });
    for (let f = 2; f <= Math.max(asignaturas.length + 200, 300); f++) {
        wa.getRow(f).getCell(3).dataValidation = lista('A', cursos.length);
        wa.getRow(f).getCell(4).dataValidation = lista('B', docentes.length);
    }
    for (let f = 2; f <= matriculas.length + MAX_FILAS; f++) wm.getRow(f).getCell(4).dataValidation = lista('C', asignaturas.length);

    const ins = wb.addWorksheet('Instrucciones');
    ins.getColumn(1).width = 115;
    [
        'CEPDECO · Cursos, asignaturas y matrículas',
        '',
        'Hoja "Asignaturas": qué materias hay, a qué curso pertenecen y qué docente las dicta.',
        '  · Para corregir: cambia el nombre, el curso o el docente (usuario del docente, de la lista). No cambies la columna ID.',
        '  · Para crear una asignatura: agrega una fila nueva SIN ID.',
        '  · Curso vacío = asignatura general. Docente vacío = sin docente.',
        'Hoja "Matrículas": qué estudiante ve qué asignatura y con qué docente (filtra con las flechas del encabezado).',
        '  · Para matricular: agrega una fila con el usuario del estudiante, la asignatura (de la lista) y el periodo. Si el periodo va vacío se usa el actual.',
        '  · Las columnas "informativo" no se leen: el portal las llena al descargar.',
        '  · Borrar una fila NO quita la matrícula (así no se pierden notas). Para retirar a un estudiante, habla con quien administra el portal.',
        'Sube el archivo en Administración > Cursos y asignaturas > Cargar Excel. Verás qué se crea y qué cambia; nada se guarda hasta que confirmes.',
        'Este archivo tiene datos personales: guárdalo en un lugar seguro y bórralo cuando ya no lo necesites.'
    ].forEach((t, i) => { const c = ins.getCell(i + 1, 1); c.value = t; if (i === 0) c.font = { bold: true, size: 14, color: { argb: AZUL } }; });
    return wb;
}

function leerAcademico(wb) {
    const wa = wb.getWorksheet('Asignaturas');
    const wm = wb.getWorksheet('Matrículas');
    if (!wa && !wm) return { error: 'El archivo no tiene las hojas "Asignaturas" ni "Matrículas". Descarga el Excel del portal y úsalo tal cual.' };
    const asignaturas = [];
    const matriculas = [];
    if (wa) for (let f = 2; f <= wa.rowCount; f++) {
        const r = wa.getRow(f);
        const v = [1, 2, 3, 4].map((c) => texto(r.getCell(c).value));
        if (v.every((x) => !x)) continue;
        if (asignaturas.length >= MAX_FILAS) return { error: `Máximo ${MAX_FILAS} asignaturas por archivo.` };
        asignaturas.push({ fila: f, id: v[0], nombre: v[1].replace(/\s+/g, ' '), curso: v[2], docente: v[3] });
    }
    if (wm) for (let f = 2; f <= wm.rowCount; f++) {
        const r = wm.getRow(f);
        const usuario = texto(r.getCell(1).value);
        const asignatura = texto(r.getCell(4).value).replace(/\s+/g, ' ');
        const periodo = texto(r.getCell(7).value).toUpperCase();
        if (!usuario && !asignatura) continue;
        if (matriculas.length >= 5000) return { error: 'Máximo 5000 matrículas por archivo.' };
        matriculas.push({ fila: f, usuario, asignatura, periodo });
    }
    return { asignaturas, matriculas };
}

module.exports = { leer, enviar, plantillaNotas, leerNotas, plantillaUsuarios, leerUsuarios, plantillaAcademico, leerAcademico, TIPOS_DOCUMENTO };
