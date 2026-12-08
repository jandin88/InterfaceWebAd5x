import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

export const uploadLimit = 250 * 1024 * 1024;
export const validPrintFileName = name => typeof name === 'string' && name === name.trim()
  && Buffer.byteLength(name) <= 200 && !/[\\/"\u0000-\u001f\u007f]/.test(name)
  && /.+\.(3mf|gcode|gx)$/i.test(name);

export async function uploadPrintFile({ origin, serialNumber, checkCode, name, size, source, signal }) {
  const boundary = `ad5x-${randomUUID()}`;
  const header = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="gcodeFile"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
  async function* body() {
    yield header;
    let bytes = 0;
    for await (const chunk of source) {
      bytes += chunk.length;
      if (bytes > size) throw new Error('Tamanho do arquivo não corresponde ao envio.');
      yield chunk;
    }
    if (bytes !== size) throw new Error('O arquivo chegou incompleto.');
    yield footer;
  }

  const response = await fetch(new URL('/uploadGcode', origin), {
    method: 'POST', redirect: 'error', duplex: 'half', signal,
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(header.length + size + footer.length),
      serialNumber, checkCode, fileSize: String(size), printNow: 'false',
      levelingBeforePrint: 'false', flowCalibration: 'false', firstLayerInspection: 'false',
      timeLapseVideo: 'false', useMatlStation: 'false', gcodeToolCnt: '0', materialMappings: 'W10=',
    },
    body: Readable.from(body()),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('A AD5X recusou o upload HTTP.');
  }
  const result = await response.json();
  if (!Number.isInteger(result?.code)) throw new Error('Resposta inválida durante o upload.');
  return result.code;
}
