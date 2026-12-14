// The landing page's background: the solar system, drawn with three.js (vendor/three.min.js, r128, MIT). The eight
// planets and the Moon orbit the Sun on invisible paths; every surface is painted here, from noise, so the page loads
// no pictures. The scene sits behind the whole page (#cosmos, fixed), takes no clicks and no scrolling: the camera
// follows the reader down the page and leans a little towards the pointer, and the scene dims as the reader leaves
// the hero, so the bands below stay readable.
//
// It costs the reader as little as it can: nothing at all without WebGL or with Save-Data on; one still frame when the
// reader asks for reduced motion; textures painted a planet at a time after the page has shown; at most 60 frames a
// second on a large screen and 30 on a small one; nothing while the tab is hidden. Without it the page is as before.
(() => {
  const host = document.getElementById('cosmos');
  if (!host || !window.THREE || (navigator.connection && navigator.connection.saveData)) return;
  const T = window.THREE;
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const small = Math.min(innerWidth, innerHeight) < 700;
  const TEX = small ? 384 : 512;                  // a planet's map is TEX x TEX/2
  const SEG = small ? 40 : 64;                    // a sphere's segments
  const FRAME = small ? 1000 / 30 : 1000 / 61;    // the shortest time between two frames, in ms

  let renderer;
  try {
    renderer = new T.WebGLRenderer({ antialias: !small, powerPreference: 'low-power', alpha: false });
  } catch (e) {
    return;                                       // no WebGL: the page keeps its plain ground
  }
  const BG = 0x02040a;
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.5));   // a background needs no more
  renderer.setClearColor(BG, 1);
  renderer.toneMapping = T.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.22;
  host.appendChild(renderer.domElement);

  const scene = new T.Scene();
  scene.fog = new T.FogExp2(BG, 0.0038);
  const camera = new T.PerspectiveCamera(44, 1, 0.1, 600);
  const cosmos = new T.Group();                   // tilted, for a sweeping diagonal view
  cosmos.rotation.z = 0.21;
  cosmos.rotation.x = 0.13;
  scene.add(cosmos);

  let width = 0, height = 0;
  const size = () => {
    const w = host.clientWidth, h = host.clientHeight;
    if (w === width && Math.abs(h - height) < 120 && height) return;   // a phone's address bar comes and goes
    width = w; height = h;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    // the Sun stands right of centre on a wide screen, beside the hero's headline rather than under it
    if (w > 900) camera.setViewOffset(w, h, -w * 0.16, h * 0.04, w, h); else camera.clearViewOffset();
    camera.updateProjectionMatrix();
  };

  // ---- noise, for the surfaces ------------------------------------------------------------------------------------
  const hash = (x, y) => { const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123; return n - Math.floor(n); };
  const noise = (x, y) => {
    const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
    const a = hash(ix, iy), b = hash(ix + 1, iy), c = hash(ix, iy + 1), d = hash(ix + 1, iy + 1);
    return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
  };
  const fbm = (x, y, octaves = 5) => {
    let v = 0, amp = 0.5, f = 1;
    for (let i = 0; i < octaves; i++) { v += amp * noise(x * f, y * f); f *= 2.04; amp *= 0.5; }
    return v;
  };
  const clamp = (v) => Math.min(255, Math.max(0, v));

  // A painter: paint(x, y, u, v, nx, nz, put) for every texel, where (u, v) is the position on the map, (nx, nz) a
  // point on a circle for longitude (so the map's seam does not show), and put(layer, r, g, b, a) writes one texel.
  const painted = (w, h, layers, paint) => {
    const canvases = layers.map(() => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; });
    const images = canvases.map((c) => c.getContext('2d').createImageData(w, h));
    let i = 0;
    const put = (layer, r, g, b, a = 255) => {
      const d = images[layer].data;
      d[i] = clamp(r); d[i + 1] = clamp(g); d[i + 2] = clamp(b); d[i + 3] = clamp(a);
    };
    for (let y = 0; y < h; y++) {
      const v = y / h;
      for (let x = 0; x < w; x++) {
        const angle = (x / w) * Math.PI * 2;
        i = (y * w + x) * 4;
        paint(x, y, x / w, v, Math.cos(angle), Math.sin(angle), put);
      }
    }
    const out = {};
    layers.forEach((name, k) => {
      canvases[k].getContext('2d').putImageData(images[k], 0, 0);
      const t = new T.CanvasTexture(canvases[k]);
      t.anisotropy = 4;
      out[name] = t;
    });
    return out;
  };

  const glow = (inner, mid, outer, s = 256) => {
    const c = document.createElement('canvas');
    c.width = c.height = s;
    const ctx = c.getContext('2d'), g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    g.addColorStop(0, inner); g.addColorStop(0.28, mid); g.addColorStop(0.68, outer); g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);
    return new T.CanvasTexture(c);
  };

  const JUPITER = [[112, 96, 84], [188, 170, 148], [146, 96, 68], [232, 222, 206], [168, 92, 58], [242, 232, 214],
    [174, 88, 52], [228, 216, 196], [142, 98, 72], [182, 166, 144], [104, 90, 78]];
  const SATURN = [[138, 132, 114], [198, 182, 146], [224, 208, 168], [186, 168, 132], [236, 222, 184], [216, 198, 158],
    [184, 166, 128], [212, 194, 154], [152, 142, 118]];

  // banded gas giants, Jupiter with its Great Red Spot
  const gasGiant = (jupiter) => {
    const bands = jupiter ? JUPITER : SATURN, w = TEX, h = TEX / 2;
    return painted(w, h, ['map', 'bumpMap'], (x, y, u, v, cx, cz, put) => {
      const nx = cx * 2.2, nz = cz * 2.2;
      const turb = fbm(nx * 2.5 + v * 6, nz * 2.5 + v * 14, 5);
      const eddy = fbm(nx * 7 - v * 12, nz * 7 + v * 22, 4);
      const wv = v + (turb - 0.5) * (jupiter ? 0.042 : 0.016) + (eddy - 0.5) * 0.012;
      const pos = Math.abs(wv * (bands.length - 1));
      const i0 = Math.floor(pos) % bands.length, i1 = (i0 + 1) % bands.length;
      const f = pos - Math.floor(pos), s = f * f * (3 - 2 * f), c0 = bands[i0], c1 = bands[i1];
      let storm = 0;
      if (jupiter) {
        const d = Math.hypot((u - 0.36) * 2.4, (v - 0.62) * 5.6);
        if (d < 0.3) storm = Math.pow(1 - d / 0.3, 1.3) * (0.65 + 0.35 * (Math.sin(d * 30 + eddy * 5.5) * 0.5 + 0.5));
      }
      const polar = 1 - Math.pow(Math.abs(v - 0.5) * 1.92, 4) * 0.48, k = 0.88 + eddy * 0.24;
      let r = (c0[0] + (c1[0] - c0[0]) * s) * k, g = (c0[1] + (c1[1] - c0[1]) * s) * k, b = (c0[2] + (c1[2] - c0[2]) * s) * k;
      if (storm > 0) { r = r * (1 - storm) + 214 * storm; g = g * (1 - storm) + 92 * storm; b = b * (1 - storm) + 56 * storm; }
      put(0, r * polar, g * polar, b * polar);
      const bump = (turb * 0.65 + eddy * 0.35) * 255;
      put(1, bump, bump, bump);
    });
  };

  // ice giants: Uranus pale cyan, Neptune deep blue with its dark spot and white clouds
  const iceGiant = (neptune) => painted(TEX, TEX / 2, ['map'], (x, y, u, v, cx, cz, put) => {
    const nx = cx * 2.2, nz = cz * 2.2, lat = Math.abs(v - 0.5) * 2;
    const band = Math.sin(v * Math.PI * (neptune ? 12 : 6)) * 0.5 + 0.5;
    const eddy = fbm(nx * 3, nz * 3 + v * 12, 4);
    let r, g, b;
    if (!neptune) {
      r = 118 + band * 24 + eddy * 18; g = 198 + band * 26 + eddy * 20; b = 216 + band * 22 + eddy * 18;
    } else {
      r = 26 + band * 22 + eddy * 18; g = 72 + band * 38 + eddy * 26; b = 188 + band * 42 + eddy * 24;
      const d = Math.hypot((u - 0.58) * 2.8, (v - 0.58) * 6);
      if (d < 0.25) { const k = Math.pow(1 - d / 0.25, 1.5) * 0.72; r *= 1 - k * 0.65; g *= 1 - k * 0.65; b *= 1 - k * 0.45; }
      const cirrus = fbm(nx * 8, nz * 8 + v * 28, 4);
      if (cirrus > 0.72) { const k = Math.min(1, (cirrus - 0.72) * 5); r = r * (1 - k) + 215 * k; g = g * (1 - k) + 232 * k; b = b * (1 - k) + 255 * k; }
    }
    const limb = 1 - Math.pow(lat, 3.5) * 0.28;
    put(0, r * limb, g * limb, b * limb);
  });

  // Venus: golden cloud decks
  const venus = () => painted(TEX, TEX / 2, ['map'], (x, y, u, v, cx, cz, put) => {
    const nx = cx * 2, nz = cz * 2, chevron = Math.abs(v - 0.5) * 2.2;
    const s = 0.72 + fbm(nx * 2.4 + chevron * 2.5, nz * 2.4 + v * 9, 5) * 0.24 + fbm(nx * 6, nz * 6 + v * 16, 4) * 0.12;
    put(0, 238 * s, 196 * s, 128 * s);
  });

  // Mars: rust deserts, dark basalt, polar caps
  const mars = () => painted(TEX, TEX / 2, ['map', 'bumpMap'], (x, y, u, v, cx, cz, put) => {
    const nx = cx * 2.4 + 4.2, nz = cz * 2.4 + 4.2, ny = (v - 0.5) * 3.2, lat = Math.abs(v - 0.5) * 2;
    const terrain = fbm(nx * 1.6, nz * 1.6 + ny * 1.2, 6), detail = fbm(nx * 7.5, nz * 7.5 + ny * 5, 4);
    let r, g, b, bump;
    if (lat > 0.88 - (detail - 0.5) * 0.05) { r = 242; g = 238; b = 234; bump = 175; }
    else if (terrain < 0.46) {
      const d = terrain / 0.46;
      r = 98 + d * 52 + detail * 24; g = 46 + d * 28 + detail * 14; b = 32 + d * 18 + detail * 10; bump = 45 + d * 55;
    } else {
      const k = (terrain - 0.46) / 0.54;
      r = 186 + k * 46 + detail * 22; g = 86 + k * 42 + detail * 18; b = 48 + k * 24 + detail * 12; bump = 100 + k * 155;
    }
    put(0, r, g, b);
    put(1, bump, bump, bump);
  });

  // Earth: oceans, land, ice, and a separate cloud layer
  const earth = () => painted(TEX, TEX / 2, ['map', 'bumpMap', 'specularMap', 'cloudMap'], (x, y, u, v, cx, cz, put) => {
    const nx = cx * 2.4, nz = cz * 2.4, ny = (v - 0.5) * 3.2, lat = Math.abs(v - 0.5) * 2;
    const elevation = fbm(nx * 1.45 + ny * 0.6, nz * 1.45 - ny * 0.6, 6), detail = fbm(nx * 6.5, nz * 6.5 + ny * 4, 4);
    const sea = 0.5;
    let r, g, b, bump, spec;
    if (lat > 0.82 - (detail - 0.5) * 0.07) { r = 240 + detail * 15; g = 246 + detail * 9; b = 254; bump = 155 + detail * 40; spec = 95; }
    else if (elevation < sea) {
      const shelf = Math.pow(1 - Math.min(1, (sea - elevation) / 0.22), 3);
      r = 8 + shelf * 28 + detail * 6; g = 42 + shelf * 98 + detail * 12; b = 112 + shelf * 116 + detail * 16; bump = 10; spec = 240;
    } else {
      const k = Math.min(1, (elevation - sea) / 0.34);
      if (k < 0.12) { r = 186 + detail * 30; g = 166 + detail * 26; b = 112 + detail * 18; }
      else if (k < 0.58) { r = 34 + k * 52 + detail * 26; g = 104 + k * 38 + detail * 32; b = 46 + detail * 20; }
      else if (k < 0.82) { r = 122 + detail * 42; g = 110 + detail * 38; b = 98 + detail * 34; }
      else { r = 238 + detail * 17; g = 242 + detail * 13; b = 250; }
      bump = 110 + k * 145; spec = 20;
    }
    put(0, r, g, b);
    put(1, bump, bump, bump);
    put(2, spec, spec, spec);
    const warp = fbm(nx * 2.2, nz * 2.2 + ny * 2, 4);
    const cloud = fbm(nx * 3.2 + (warp - 0.5) * 1.8, nz * 3.2 + ny * 3.5 + (warp - 0.5) * 1.8, 5);
    put(3, 248, 251, 255, Math.pow(Math.max(0, Math.min(1, (cloud - 0.49) * 4.2)), 1.35) * 235);
  });

  // cratered bodies: Mercury and the Moon (small, so a smaller map)
  const cratered = (tint, seed) => {
    const w = TEX / 2, h = TEX / 4, scale = w / 512, craters = [];
    for (let i = 0; i < 85; i++) {
      craters.push({ x: (Math.sin(i * 91.7 + seed) * 0.5 + 0.5) * w, y: (Math.cos(i * 47.3 + seed) * 0.5 + 0.5) * h,
        r: (3 + (Math.sin(i * 19.1 + seed) * 0.5 + 0.5) * 22) * scale });
    }
    return painted(w, h, ['map', 'bumpMap'], (x, y, u, v, cx, cz, put) => {
      const nx = cx * 3 + seed, nz = cz * 3 + seed, ny = (v - 0.5) * 4;
      let hv = fbm(nx * 1.4, nz * 1.4 + ny, 5) * 0.65 + fbm(nx * 9, nz * 9 + ny * 6, 3) * 0.35;
      for (const c of craters) {
        let dx = Math.abs(x - c.x);
        if (dx > w / 2) dx = w - dx;
        const d = Math.hypot(dx, y - c.y);
        if (d < c.r * 1.25) {
          const n = d / c.r;
          hv += n < 0.85 ? -(1 - (n / 0.85) ** 2) * 0.35 : Math.sin(((n - 0.85) / 0.4) * Math.PI) * 0.18;
        }
      }
      hv = Math.max(0, Math.min(1, hv));
      const s = 64 + hv * 134;
      put(0, s * tint[0], s * tint[1], s * tint[2]);
      put(1, hv * 255, hv * 255, hv * 255);
    });
  };

  // Saturn's rings (C, B, the Cassini Division, A with the Encke Gap, F) or Uranus's narrow ones
  const rings = (saturn) => {
    const W = 1024, c = document.createElement('canvas');
    c.width = W; c.height = 2;
    const ctx = c.getContext('2d'), img = ctx.createImageData(W, 2);
    for (let x = 0; x < W; x++) {
      const u = x / W;
      let a = 0, r = 215, g = 225, b = 240;
      if (saturn) {
        if (u > 0.06 && u < 0.96) {
          const lets = 0.65 + 0.2 * Math.sin(u * 190) + 0.1 * Math.cos(u * 420) + 0.05 * Math.sin(u * 860);
          if (u < 0.24) { a = ((u - 0.06) / 0.18) * 0.34 * lets; r = 158; g = 152; b = 142; }
          else if (u < 0.56) { a = 0.88 * lets; r = 236; g = 222; b = 192; }
          else if (u < 0.61) a = 0.04;
          else if (u < 0.88) { a = 0.66 * lets * (Math.abs(u - 0.79) < 0.008 ? 0.1 : 1); r = 208; g = 198; b = 180; }
          else if (u > 0.91 && u < 0.935) { a = 0.45; r = 224; g = 214; b = 196; }
        }
      } else if ((u > 0.25 && u < 0.27) || (u > 0.42 && u < 0.44) || (u > 0.62 && u < 0.65)) { a = 0.28; r = 145; g = 218; b = 235; }
      else if (u > 0.82 && u < 0.87) { a = 0.52; r = 165; g = 230; b = 245; }
      for (let y = 0; y < 2; y++) {
        const i = (y * W + x) * 4;
        img.data[i] = r; img.data[i + 1] = g; img.data[i + 2] = b; img.data[i + 3] = Math.max(0, Math.min(1, a)) * 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return new T.CanvasTexture(c);
  };

  // ---- an atmosphere: a rim that glows on the Sun's side ----------------------------------------------------------
  const atmospheres = [];
  const atmosphere = (radius, day, twilight, intensity) => {
    const uniforms = { uDay: { value: new T.Color(day) }, uTwilight: { value: new T.Color(twilight) },
      uStar: { value: new T.Vector3() }, uIntensity: { value: intensity } };
    atmospheres.push(uniforms);
    return new T.Mesh(new T.SphereGeometry(radius * 1.075, 48, 48), new T.ShaderMaterial({
      uniforms,
      vertexShader: `varying vec3 vN; varying vec3 vP;
        void main() { vN = normalize(mat3(modelMatrix) * normal); vec4 p = modelMatrix * vec4(position, 1.0); vP = p.xyz;
          gl_Position = projectionMatrix * viewMatrix * p; }`,
      fragmentShader: `uniform vec3 uDay; uniform vec3 uTwilight; uniform vec3 uStar; uniform float uIntensity;
        varying vec3 vN; varying vec3 vP;
        void main() { vec3 view = normalize(cameraPosition - vP); vec3 light = normalize(uStar - vP);
          float fresnel = pow(1.0 - max(dot(view, vN), 0.0), 3.4);
          float sun = smoothstep(-0.35, 0.85, dot(vN, light));
          gl_FragColor = vec4(mix(uTwilight, uDay, sun), clamp(fresnel * (0.28 + 0.72 * sun) * uIntensity, 0.0, 0.92)); }`,
      transparent: true, blending: T.AdditiveBlending, side: T.BackSide, depthWrite: false,
    }));
  };

  // ---- light ------------------------------------------------------------------------------------------------------
  scene.add(new T.AmbientLight(0x16243d, 0.42));
  cosmos.add(new T.PointLight(0xfff1d6, 3.6, 160, 1.15));
  const rim = new T.DirectionalLight(0x8ea9ff, 0.35);   // the site's periwinkle
  rim.position.set(-22, 16, -24);
  scene.add(rim);

  // ---- the backdrop: nebulae, a galactic band of stars, and stars all round ----------------------------------------
  const backdrop = new T.Group();
  scene.add(backdrop);
  const nebulaA = glow('rgba(142, 169, 255, 0.14)', 'rgba(116, 205, 239, 0.04)', 'rgba(0, 0, 0, 0)', 512);
  const nebulaB = glow('rgba(49, 46, 129, 0.16)', 'rgba(99, 102, 241, 0.04)', 'rgba(0, 0, 0, 0)', 512);
  [[nebulaA, [-26, 14, -46], [64, 38], 0.4], [nebulaB, [28, -14, -52], [72, 42], -0.3],
    [nebulaA, [4, 2, -62], [96, 30], 0.25], [nebulaB, [-16, -20, -48], [56, 32], 0.7]].forEach(([map, p, s, rot]) => {
    const sprite = new T.Sprite(new T.SpriteMaterial({ map, transparent: true, blending: T.AdditiveBlending, depthWrite: false, rotation: rot }));
    sprite.position.set(p[0], p[1], p[2]);
    sprite.scale.set(s[0], s[1], 1);
    backdrop.add(sprite);
  });

  const STARS = small ? 1800 : 3400;
  const position = new Float32Array(STARS * 3), color = new Float32Array(STARS * 3);
  const sizes = new Float32Array(STARS), phases = new Float32Array(STARS);
  const tints = [0xffffff, 0xe0f2fe, 0xbae6fd, 0xfef3c7, 0x93c5fd].map((c) => new T.Color(c));
  for (let i = 0; i < STARS; i++) {
    const band = i < STARS * 0.44;
    let x, y, z;
    if (band) {
      const u = (Math.random() - 0.5) * 145, spread = (Math.random() - 0.5) * 17 * Math.exp(-Math.abs(u) * 0.014), a = 0.26;
      x = u * Math.cos(a) - spread * Math.sin(a); y = u * Math.sin(a) + spread * Math.cos(a); z = -32 - Math.random() * 68;
    } else {
      const r = 58 + Math.random() * 98, th = Math.random() * Math.PI * 2, ph = Math.acos(2 * Math.random() - 1);
      x = r * Math.sin(ph) * Math.cos(th); y = r * Math.sin(ph) * Math.sin(th); z = r * Math.cos(ph);
    }
    position.set([x, y, z], i * 3);
    const c = tints[Math.floor(Math.random() * tints.length)], k = 0.52 + Math.random() * 0.48;
    color.set([c.r * k, c.g * k, c.b * k], i * 3);
    sizes[i] = band ? 0.4 + Math.random() * 1.15 : 0.65 + Math.random() * 1.75;
    phases[i] = Math.random() * Math.PI * 2;
  }
  const starGeo = new T.BufferGeometry();
  starGeo.setAttribute('position', new T.BufferAttribute(position, 3));
  starGeo.setAttribute('color', new T.BufferAttribute(color, 3));
  starGeo.setAttribute('aSize', new T.BufferAttribute(sizes, 1));
  starGeo.setAttribute('aPhase', new T.BufferAttribute(phases, 1));
  const starMat = new T.ShaderMaterial({
    uniforms: { uTime: { value: 0 }, uPixelRatio: { value: renderer.getPixelRatio() } },
    vertexShader: `attribute float aSize; attribute float aPhase; varying vec3 vColor; varying float vTwinkle;
      uniform float uTime; uniform float uPixelRatio;
      void main() { vColor = color; vTwinkle = 0.72 + 0.28 * sin(uTime * 1.7 + aPhase);
        vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_PointSize = aSize * uPixelRatio * (115.0 / -mv.z);
        gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `varying vec3 vColor; varying float vTwinkle;
      void main() { float d = length(gl_PointCoord - vec2(0.5)); if (d > 0.5) discard;
        gl_FragColor = vec4(vColor, (smoothstep(0.5, 0.04, d) + exp(-d * 7.5) * 0.65) * vTwinkle); }`,
    transparent: true, vertexColors: true, depthWrite: false, blending: T.AdditiveBlending,
  });
  backdrop.add(new T.Points(starGeo, starMat));

  // ---- the Sun ----------------------------------------------------------------------------------------------------
  cosmos.add(new T.Mesh(new T.SphereGeometry(0.92, 48, 48), new T.MeshBasicMaterial({ color: 0xfff4dc, toneMapped: false })));
  const corona = new T.Sprite(new T.SpriteMaterial({
    map: glow('rgba(255, 250, 235, 1)', 'rgba(255, 185, 45, 0.55)', 'rgba(255, 120, 0, 0)'),
    transparent: true, blending: T.AdditiveBlending, depthWrite: false,
  }));
  corona.scale.set(7.6, 7.6, 1);
  cosmos.add(corona);

  // ---- the orbits: ellipses, each tilted a little, never drawn -----------------------------------------------------
  const orbit = (rx, rz, ex, ey, ez) => {
    const e = new T.Euler(ex, ey, ez, 'XYZ'), points = [];
    for (let i = 0; i <= 256; i++) {
      const a = (i / 256) * Math.PI * 2;
      points.push(new T.Vector3(Math.cos(a) * rx, 0, Math.sin(a) * rz).applyEuler(e));
    }
    return new T.CatmullRomCurve3(points, true);
  };

  // ---- the planets ------------------------------------------------------------------------------------------------
  // radius, orbit, where on it to start, orbit and spin speeds, axial tilt, atmosphere, rings, and the surface
  const PLANETS = [
    { radius: 0.52, orbit: orbit(6.2, 3.1, 0.08, 0.12, -0.05), t: 0.14, speed: 0.026, spin: 0.12, tilt: [0.03, 0, 0.02], material: () => { const m = cratered([0.96, 0.91, 0.85], 1.1); return new T.MeshStandardMaterial({ map: m.map, bumpMap: m.bumpMap, bumpScale: 0.055, roughness: 0.92, metalness: 0.06 }); }  },   // Mercury
    { radius: 0.84, orbit: orbit(8.8, 4.3, -0.05, -0.1, 0.04), t: 0.68, speed: 0.019, spin: -0.09, tilt: [0.05, 0, -0.04], air: [0xfbbf24, 0xfef3c7, 0.95], material: () => new T.MeshPhongMaterial({ map: venus().map, specular: new T.Color(0x443318), shininess: 18 })  },   // Venus
    { radius: 0.92, orbit: orbit(11.8, 5.7, 0.04, 0.08, -0.03), t: 0.05, speed: 0.015, spin: 0.38, tilt: [0.41, 0, -0.15], air: [0x0ea5e9, 0xbae6fd, 1.12], earth: true },   // Earth
    { radius: 0.68, orbit: orbit(14.8, 7.1, -0.06, 0.14, 0.05), t: 0.44, speed: 0.012, spin: 0.36, tilt: [0.44, 0, 0.12], air: [0xf97316, 0xfdba74, 0.55], material: () => { const m = mars(); return new T.MeshStandardMaterial({ map: m.map, bumpMap: m.bumpMap, bumpScale: 0.052, roughness: 0.88, metalness: 0.04 }); }  },   // Mars
    { radius: 1.88, orbit: orbit(19, 9, 0.05, -0.08, -0.04), t: 0.86, speed: 0.0085, spin: 0.56, tilt: [0.05, 0, -0.05], air: [0xfde68a, 0xfdba74, 0.68], material: () => { const m = gasGiant(true); return new T.MeshPhongMaterial({ map: m.map, bumpMap: m.bumpMap, bumpScale: 0.016, specular: new T.Color(0x28221c), shininess: 14 }); }  },   // Jupiter
    { radius: 1.56, orbit: orbit(23.6, 11, -0.07, 0.11, 0.06), t: 0.38, speed: 0.0068, spin: 0.48, tilt: [0.46, 0.12, -0.28], air: [0xfef08a, 0xfde68a, 0.65], ring: 'saturn', material: () => { const m = gasGiant(false); return new T.MeshPhongMaterial({ map: m.map, bumpMap: m.bumpMap, bumpScale: 0.012, specular: new T.Color(0x2a261e), shininess: 14 }); }  },   // Saturn
    { radius: 1.16, orbit: orbit(27.6, 12.8, 0.06, -0.14, -0.05), t: 0.55, speed: 0.0052, spin: -0.34, tilt: [1.45, 0.1, -0.25], air: [0x67e8f9, 0xcffafe, 0.85], ring: 'uranus', material: () => new T.MeshPhongMaterial({ map: iceGiant(false).map, specular: new T.Color(0x38bdf8), shininess: 22 })  },   // Uranus
    { radius: 1.12, orbit: orbit(31.2, 14.4, -0.05, 0.09, 0.04), t: 0.96, speed: 0.0042, spin: 0.36, tilt: [0.49, -0.08, 0.16], air: [0x2563eb, 0x60a5fa, 0.95], material: () => new T.MeshPhongMaterial({ map: iceGiant(true).map, specular: new T.Color(0x3b82f6), shininess: 26 })  },   // Neptune
  ];

  const RING_VERTEX = `varying vec2 vUv; varying vec3 vP;
    void main() { vUv = uv; vec4 p = modelMatrix * vec4(position, 1.0); vP = p.xyz; gl_Position = projectionMatrix * viewMatrix * p; }`;
  // a ring darkens where the planet stands between it and the Sun
  const RING_FRAGMENT = `uniform sampler2D uRing; uniform vec3 uCenter; uniform float uRadius; uniform vec3 uStar;
    varying vec2 vUv; varying vec3 vP;
    void main() { vec4 c = texture2D(uRing, vUv); if (c.a < 0.02) discard;
      vec3 toStar = normalize(uStar - vP); float proj = dot(uCenter - vP, toStar); float shade = 1.0;
      if (proj > 0.0) { float d = length(vP + toStar * proj - uCenter);
        shade = 0.14 + 0.86 * smoothstep(uRadius * 0.88, uRadius * 1.08, d); }
      gl_FragColor = vec4(c.rgb * shade, c.a * 0.94); }`;

  const planets = [];
  const addPlanet = (p) => {
    const holder = new T.Group();
    holder.rotation.set(p.tilt[0], p.tilt[1], p.tilt[2]);
    const geo = new T.SphereGeometry(p.radius, SEG, SEG);
    const entry = { holder, orbit: p.orbit, t: p.t, speed: p.speed, spin: p.spin };
    let material;
    if (p.earth) {
      const m = earth();
      material = new T.MeshPhongMaterial({ map: m.map, bumpMap: m.bumpMap, bumpScale: 0.048, specularMap: m.specularMap,
        specular: new T.Color(0x88ccff), shininess: 48 });
      entry.clouds = new T.Mesh(new T.SphereGeometry(p.radius * 1.018, SEG, SEG),
        new T.MeshPhongMaterial({ map: m.cloudMap, transparent: true, opacity: 0.9, depthWrite: false, shininess: 8 }));
      holder.add(entry.clouds);
      const moon = cratered([0.95, 0.97, 1.02], 5.7);
      entry.moon = new T.Group();
      const body = new T.Mesh(new T.SphereGeometry(p.radius * 0.27, 32, 32),
        new T.MeshStandardMaterial({ map: moon.map, bumpMap: moon.bumpMap, bumpScale: 0.025, roughness: 0.92 }));
      body.position.set(p.radius * 2.35, 0.12, 0);
      entry.moon.add(body);
      holder.add(entry.moon);
    } else {
      material = p.material();
    }
    if (p.air) holder.add(atmosphere(p.radius, p.air[0], p.air[1], p.air[2]));
    entry.mesh = new T.Mesh(geo, material);
    holder.add(entry.mesh);
    if (p.ring) {
      const saturn = p.ring === 'saturn', inner = p.radius * (saturn ? 1.28 : 1.48), outer = p.radius * (saturn ? 2.48 : 2.15);
      const ringGeo = new T.RingGeometry(inner, outer, 128, 1), pos = ringGeo.attributes.position, uv = ringGeo.attributes.uv;
      const v3 = new T.Vector3();
      for (let i = 0; i < pos.count; i++) { v3.fromBufferAttribute(pos, i); uv.setXY(i, (v3.length() - inner) / (outer - inner), 0.5); }
      entry.ring = { uRing: { value: rings(saturn) }, uCenter: { value: new T.Vector3() }, uRadius: { value: p.radius }, uStar: { value: new T.Vector3() } };
      const ring = new T.Mesh(ringGeo, new T.ShaderMaterial({ uniforms: entry.ring, vertexShader: RING_VERTEX,
        fragmentShader: RING_FRAGMENT, transparent: true, side: T.DoubleSide, depthWrite: false }));
      ring.rotation.x = Math.PI / 2;
      holder.add(ring);
    }
    holder.position.copy(p.orbit.getPointAt(p.t));
    cosmos.add(holder);
    planets.push(entry);
  };

  // ---- the camera: it follows the reader down the page and leans towards the pointer -------------------------------
  const view = { az: 0.05, el: 0.3, dist: 42, mx: 0, my: 0 };
  const target = () => {
    const page = Math.max(1, document.documentElement.scrollHeight - innerHeight);
    const down = Math.min(1, scrollY / page);
    return { az: 0.05 + down * 0.9 + view.mx * 0.12, el: 0.3 + down * 0.25 - view.my * 0.08, dist: 42 - down * 6 };
  };
  // the scene dims from the hero down, so the bands below stay readable (site.css: --cosmos-dim)
  const dim = () => {
    const d = Math.min(1, scrollY / Math.max(1, innerHeight * 0.9));
    document.documentElement.style.setProperty('--cosmos-dim', (0.18 + d * 0.5).toFixed(3));
  };
  if (!still) {
    addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse') return;
      view.mx = (e.clientX / innerWidth) * 2 - 1;
      view.my = (e.clientY / innerHeight) * 2 - 1;
    }, { passive: true });
  }
  let dimQueued = false;
  addEventListener('scroll', () => {
    if (!dimQueued) { dimQueued = true; requestAnimationFrame(() => { dimQueued = false; dim(); if (still) draw(0, 0); }); }
  }, { passive: true });

  const clock = new T.Clock(), star = new T.Vector3(), at = new T.Vector3();
  const place = (elapsed, step) => {
    starMat.uniforms.uTime.value = elapsed;
    const pulse = 7.4 + Math.sin(elapsed * 2.1) * 0.45;
    corona.scale.set(pulse, pulse, 1);
    cosmos.getWorldPosition(star);
    atmospheres.forEach((u) => u.uStar.value.copy(star));
    for (const p of planets) {
      p.t = (p.t + p.speed * step) % 1;
      p.holder.position.copy(p.orbit.getPointAt(p.t));
      p.mesh.rotation.y += p.spin * step;
      if (p.clouds) p.clouds.rotation.y += p.spin * 1.38 * step;
      if (p.moon) p.moon.rotation.y += 1.45 * step;
      if (p.ring) { p.holder.getWorldPosition(at); p.ring.uCenter.value.copy(at); p.ring.uStar.value.copy(star); }
    }
  };
  const draw = (elapsed, step) => {
    size();
    place(elapsed, step);
    const t = target(), k = still ? 1 : 0.06;
    view.az += (t.az - view.az) * k;
    view.el += (t.el - view.el) * k;
    view.dist += (t.dist - view.dist) * (still ? 1 : 0.07);
    camera.position.set(view.dist * Math.sin(view.az) * Math.cos(view.el), view.dist * Math.sin(view.el),
      view.dist * Math.cos(view.az) * Math.cos(view.el));
    camera.lookAt(0, 0, 0);
    backdrop.rotation.y = view.az * 0.14;
    backdrop.rotation.x = view.el * 0.14;
    renderer.render(scene, camera);
  };

  let last = 0;
  const loop = (now) => {
    requestAnimationFrame(loop);
    if (now - last < FRAME) return;
    last = now;
    const step = Math.min(clock.getDelta(), 0.05);
    draw(clock.getElapsedTime(), step);
  };

  // the textures are painted one planet at a time, each in its own task, so the page stays responsive meanwhile
  const later = window.requestIdleCallback ? (f) => requestIdleCallback(f, { timeout: 400 }) : (f) => setTimeout(f, 16);
  const queue = PLANETS.slice();
  const next = () => {
    if (queue.length) { addPlanet(queue.shift()); later(next); return; }
    dim();
    draw(0, 0);
    document.documentElement.classList.add('cosmic');   // site.css: the bands let the scene show through
    if (!still) { clock.getDelta(); requestAnimationFrame(loop); }
  };
  addEventListener('resize', () => { if (still) draw(0, 0); }, { passive: true });
  later(next);
})();
