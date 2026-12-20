/**
 * 3D model checks (GLB / glTF-binary and OBJ) and a dependency-free
 * image → 3D relief builder (height map → textured GLB).
 */
export interface ModelReport {
  format: 'glb' | 'obj' | 'unknown';
  meshes: number;
  vertices: number;
  triangles: number;
  materials: number;
  textures: number;
  bounds?: { min: number[]; max: number[]; size: number[] };
  issues: string[];
}

export function analyzeModel(buf: Buffer, nameHint = ''): ModelReport {
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'glTF') return analyzeGlb(buf);
  if (/\.obj$/i.test(nameHint) || /^\s*(#|v |o |g |mtllib)/m.test(buf.subarray(0, 4096).toString('utf8'))) return analyzeObj(buf.toString('utf8'));
  return { format: 'unknown', meshes: 0, vertices: 0, triangles: 0, materials: 0, textures: 0, issues: ['Not a GLB or OBJ file (cannot check it).'] };
}

function analyzeGlb(buf: Buffer): ModelReport {
  const r: ModelReport = { format: 'glb', meshes: 0, vertices: 0, triangles: 0, materials: 0, textures: 0, issues: [] };
  const version = buf.readUInt32LE(4);
  const length = buf.readUInt32LE(8);
  if (version !== 2) r.issues.push(`glTF version ${version}; only version 2 is standard.`);
  if (length !== buf.length) r.issues.push(`Header says ${length} bytes but file has ${buf.length} (truncated or padded).`);
  if (buf.length < 20) {
    r.issues.push('File too small to contain a JSON chunk.');
    return r;
  }
  const jsonLen = buf.readUInt32LE(12);
  if (buf.toString('ascii', 16, 20) !== 'JSON') {
    r.issues.push('First chunk is not JSON.');
    return r;
  }
  let gltf: any;
  try {
    gltf = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen));
  } catch {
    r.issues.push('JSON chunk is not valid JSON.');
    return r;
  }
  const binStart = 20 + jsonLen;
  const binLen = binStart + 8 <= buf.length ? buf.readUInt32LE(binStart) : 0;
  const needed = gltf.buffers?.[0]?.byteLength ?? 0;
  if (needed && binLen < needed) r.issues.push(`Binary chunk (${binLen} bytes) is smaller than the declared buffer (${needed} bytes).`);

  const accessors: any[] = gltf.accessors ?? [];
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  r.meshes = gltf.meshes?.length ?? 0;
  for (const mesh of gltf.meshes ?? []) {
    for (const p of mesh.primitives ?? []) {
      const pos = accessors[p.attributes?.POSITION];
      if (!pos) {
        r.issues.push(`Mesh "${mesh.name ?? '?'}" has a primitive without positions.`);
        continue;
      }
      r.vertices += pos.count ?? 0;
      const mode = p.mode ?? 4;
      const idx = p.indices !== undefined ? accessors[p.indices]?.count ?? 0 : pos.count ?? 0;
      if (mode === 4) r.triangles += Math.floor(idx / 3);
      else if (mode === 5 || mode === 6) r.triangles += Math.max(0, idx - 2);
      if (Array.isArray(pos.min) && Array.isArray(pos.max)) {
        for (let i = 0; i < 3; i++) {
          min[i] = Math.min(min[i], pos.min[i]);
          max[i] = Math.max(max[i], pos.max[i]);
        }
      }
    }
  }
  r.materials = gltf.materials?.length ?? 0;
  r.textures = gltf.textures?.length ?? 0;
  if (Number.isFinite(min[0])) r.bounds = { min: min.map(rnd), max: max.map(rnd), size: max.map((m, i) => rnd(m - min[i])) };
  modelIssues(r);
  return r;
}

function analyzeObj(text: string): ModelReport {
  const r: ModelReport = { format: 'obj', meshes: 0, vertices: 0, triangles: 0, materials: 0, textures: 0, issues: [] };
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const mats = new Set<string>();
  let objects = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('v ')) {
      const p = line.slice(2).trim().split(/\s+/).map(Number);
      r.vertices++;
      for (let i = 0; i < 3; i++) if (Number.isFinite(p[i])) { min[i] = Math.min(min[i], p[i]); max[i] = Math.max(max[i], p[i]); }
    } else if (line.startsWith('f ')) {
      r.triangles += Math.max(0, line.slice(2).trim().split(/\s+/).length - 2);
    } else if (line.startsWith('usemtl ')) mats.add(line.slice(7).trim());
    else if (/^[og] /.test(line)) objects++;
  }
  r.meshes = Math.max(objects, r.vertices ? 1 : 0);
  r.materials = mats.size;
  if (Number.isFinite(min[0])) r.bounds = { min: min.map(rnd), max: max.map(rnd), size: max.map((m, i) => rnd(m - min[i])) };
  modelIssues(r);
  return r;
}

function modelIssues(r: ModelReport) {
  if (!r.meshes || !r.vertices) r.issues.push('The model contains no geometry.');
  else if (r.triangles < 4) r.issues.push(`Only ${r.triangles} triangles — generation probably failed.`);
  if (r.triangles > 2_000_000) r.issues.push(`${r.triangles} triangles is very heavy for web/AR use; decimate it.`);
  if (r.bounds && r.bounds.size.some((s) => s === 0) && r.triangles > 4) r.issues.push('The model is completely flat along one axis.');
  if (r.bounds && r.bounds.size.some((s) => !Number.isFinite(s))) r.issues.push('Vertex positions contain invalid numbers.');
}

export function formatModelReport(r: ModelReport): string {
  const b = r.bounds ? `, size ${r.bounds.size.join(' × ')}` : '';
  return `${r.format.toUpperCase()}: ${r.meshes} mesh(es), ${r.vertices} vertices, ${r.triangles} triangles, ${r.materials} material(s), ${r.textures} texture(s)${b}\n` +
    (r.issues.length ? 'Issues:\n- ' + r.issues.join('\n- ') : 'Mesh checks passed.');
}

// -------------------------------------------------------- relief builder

export interface HeightMap {
  width: number;
  height: number;
  /** Row-major brightness/depth values in 0..1. */
  values: number[];
}

/**
 * Offline 2D→3D: turn an image into a textured relief (2.5D) mesh.
 * Brightness (or a depth map) becomes height; the original image is the texture.
 */
export function buildReliefGlb(map: HeightMap, texturePng: Buffer | undefined, opts: { depth?: number; invert?: boolean; base?: boolean } = {}): Buffer {
  const { width: w, height: h, values } = map;
  if (w < 2 || h < 2 || values.length !== w * h) throw new Error('height map must be at least 2×2 and match width×height');
  const depth = opts.depth ?? 0.15;
  const aspect = w / h;
  const sx = aspect >= 1 ? 1 : aspect;
  const sy = aspect >= 1 ? 1 / aspect : 1;

  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = values[y * w + x];
      if (opts.invert) v = 1 - v;
      pos.push((x / (w - 1) - 0.5) * sx, (0.5 - y / (h - 1)) * sy, v * depth);
      uv.push(x / (w - 1), y / (h - 1));
    }
  }
  for (let y = 0; y < h - 1; y++) {
    for (let x = 0; x < w - 1; x++) {
      const a = y * w + x, b = a + 1, c = a + w, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  if (opts.base !== false) {
    // Flat back + side-wall strips: a closed, manifold solid (every edge shared by exactly two
    // triangles, outward-facing winding) so it can be 3D-printed and processed by any tool.
    const back = pos.length / 3;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        pos.push((x / (w - 1) - 0.5) * sx, (0.5 - y / (h - 1)) * sy, -0.02);
        uv.push(x / (w - 1), y / (h - 1));
      }
    }
    for (let y = 0; y < h - 1; y++) {
      for (let x = 0; x < w - 1; x++) {
        const a = back + y * w + x, b = a + 1, c = a + w, d = c + 1;
        idx.push(a, b, c, b, d, c); // reversed winding → faces away from the viewer
      }
    }
    // Boundary loop, clockwise as seen from the front: top L→R, right T→B, bottom R→L, left B→T.
    const loop: number[] = [];
    for (let x = 0; x < w - 1; x++) loop.push(x);
    for (let y = 0; y < h - 1; y++) loop.push(y * w + w - 1);
    for (let x = w - 1; x > 0; x--) loop.push((h - 1) * w + x);
    for (let y = h - 1; y > 0; y--) loop.push(y * w);
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i], b = loop[(i + 1) % loop.length];
      idx.push(a, b, a + back, b, b + back, a + back);
    }
  }
  return encodeGlb(pos, uv, idx, texturePng);
}

function encodeGlb(pos: number[], uv: number[], idx: number[], png?: Buffer): Buffer {
  const pad4 = (b: Buffer, fill = 0) => (b.length % 4 ? Buffer.concat([b, Buffer.alloc(4 - (b.length % 4), fill)]) : b);
  const posBuf = Buffer.from(new Float32Array(pos).buffer);
  const uvBuf = Buffer.from(new Float32Array(uv).buffer);
  const idxBuf = pad4(Buffer.from(new Uint32Array(idx).buffer));
  const imgBuf = png ? pad4(png) : Buffer.alloc(0);
  const bin = Buffer.concat([posBuf, uvBuf, idxBuf, imgBuf]);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], pos[i + k]); max[k] = Math.max(max[k], pos[i + k]); }

  const views: any[] = [
    { buffer: 0, byteOffset: 0, byteLength: posBuf.length, target: 34962 },
    { buffer: 0, byteOffset: posBuf.length, byteLength: uvBuf.length, target: 34962 },
    { buffer: 0, byteOffset: posBuf.length + uvBuf.length, byteLength: idx.length * 4, target: 34963 },
  ];
  const gltf: any = {
    asset: { version: '2.0', generator: 'Omni Agent relief builder' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'relief' }],
    meshes: [{ name: 'relief', primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: pos.length / 3, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5126, count: uv.length / 2, type: 'VEC2' },
      { bufferView: 2, componentType: 5125, count: idx.length, type: 'SCALAR' },
    ],
    bufferViews: views,
    buffers: [{ byteLength: bin.length }],
    materials: [{ name: 'image', doubleSided: true, pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 0.9, ...(png ? { baseColorTexture: { index: 0 } } : { baseColorFactor: [0.8, 0.8, 0.8, 1] }) } }],
  };
  if (png) {
    views.push({ buffer: 0, byteOffset: posBuf.length + uvBuf.length + idxBuf.length, byteLength: png.length });
    gltf.images = [{ bufferView: 3, mimeType: 'image/png' }];
    gltf.samplers = [{ magFilter: 9729, minFilter: 9987, wrapS: 33071, wrapT: 33071 }];
    gltf.textures = [{ source: 0, sampler: 0 }];
  }
  const json = pad4(Buffer.from(JSON.stringify(gltf), 'utf8'), 0x20);
  const header = Buffer.alloc(12);
  const total = 12 + 8 + json.length + 8 + bin.length;
  header.write('glTF', 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);
  const jh = Buffer.alloc(8);
  jh.writeUInt32LE(json.length, 0);
  jh.write('JSON', 4);
  const bh = Buffer.alloc(8);
  bh.writeUInt32LE(bin.length, 0);
  bh.write('BIN\0', 4);
  return Buffer.concat([header, jh, json, bh, bin]);
}

function rnd(n: number): number {
  return Math.round(n * 1000) / 1000;
}
