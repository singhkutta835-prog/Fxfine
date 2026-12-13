/* FxFine Replay: real-time 3D scene (raw WebGL2, no libraries).
   Candles rise as the replay cursor passes; a phone plays the real app demo.
   Modes (canvas[data-mode]): story = scroll-driven camera, phone = idle phone, ambient = candles only. */
(() => {
  'use strict';
  const canvas = document.getElementById('fx-canvas');
  if (!canvas) return;
  const mode = canvas.dataset.mode || 'ambient';
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'high-performance' });
  if (!gl) { document.documentElement.classList.add('no-gl'); return; }

  /* ---------- math (column-major) ---------- */
  const M = {
    persp(fov, asp, n, f, shx, shy) {
      const t = 1 / Math.tan(fov / 2), o = new Float32Array(16);
      o[0] = t / asp; o[5] = t; o[8] = shx; o[9] = shy; o[10] = (f + n) / (n - f); o[11] = -1; o[14] = 2 * f * n / (n - f); return o;
    },
    look(e, c, u) {
      let zx = e[0] - c[0], zy = e[1] - c[1], zz = e[2] - c[2], l = Math.hypot(zx, zy, zz); zx /= l; zy /= l; zz /= l;
      let xx = u[1] * zz - u[2] * zy, xy = u[2] * zx - u[0] * zz, xz = u[0] * zy - u[1] * zx; l = Math.hypot(xx, xy, xz); xx /= l; xy /= l; xz /= l;
      const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
      return new Float32Array([xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0,
        -(xx * e[0] + xy * e[1] + xz * e[2]), -(yx * e[0] + yy * e[1] + yz * e[2]), -(zx * e[0] + zy * e[1] + zz * e[2]), 1]);
    },
    mul(a, b) {
      const o = new Float32Array(16);
      for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
        o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
      }
      return o;
    },
    model(x, y, z, yaw, pitch, s) {
      const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
      // R = Ry * Rx, then scale, then translate
      return new Float32Array([
        cy * s, 0, -sy * s, 0,
        sy * sp * s, cp * s, cy * sp * s, 0,
        sy * cp * s, -sp * s, cy * cp * s, 0,
        x, y, z, 1]);
    },
  };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const ease = t => t * t * (3 - 2 * t);

  /* ---------- gl helpers ---------- */
  function prog(vs, fs) {
    const mk = (t, s) => { const sh = gl.createShader(t); gl.shaderSource(sh, s); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) console.error(gl.getShaderInfoLog(sh), s.slice(0, 80)); return sh; };
    const p = gl.createProgram(); gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) console.error(gl.getProgramInfoLog(p));
    const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); u[a.name.replace('[0]', '')] = gl.getUniformLocation(p, a.name); }
    return { p, u };
  }
  const H = '#version 300 es\nprecision highp float;\n';

  /* ---------- shaders ---------- */
  const PHONE = prog(H + `layout(location=0) in vec3 aP; layout(location=1) in vec3 aN; uniform mat4 uVP, uM; out vec3 vN; out vec3 vW;
    void main(){ vec4 W=uM*vec4(aP,1.); vW=W.xyz; vN=mat3(uM)*aN; gl_Position=uVP*W; }`,
    H + `in vec3 vN; in vec3 vW; uniform vec3 uCam, uTint; uniform float uDim; out vec4 o;
    void main(){
      vec3 N=normalize(vN), V=normalize(uCam-vW), R=reflect(-V,N);
      float env=smoothstep(-.3,1.,R.y)*.35 + pow(max(dot(R,normalize(vec3(.5,.7,.55))),0.),22.)*1.35 + pow(max(dot(R,normalize(vec3(-.8,.15,.4))),0.),14.)*.55;
      float fr=pow(1.-max(dot(N,V),0.),3.);
      vec3 c=vec3(.028,.030,.040)+env*vec3(.62,.60,.56)*.30+fr*mix(vec3(.62,.50,1.),uTint,.6)*.36;
      o=vec4(c*uDim,1.);
    }`);

  const SCREEN = prog(H + `layout(location=0) in vec3 aP; layout(location=2) in vec2 aUV; uniform mat4 uVP, uM; out vec2 uv; out vec3 vW;
    void main(){ vec4 W=uM*vec4(aP,1.); vW=W.xyz; uv=aUV; gl_Position=uVP*W; }`,
    H + `in vec2 uv; in vec3 vW; uniform sampler2D uTex; uniform float uFade, uYaw, uDim, uBack; uniform vec2 uHalf; uniform float uRad; out vec4 o;
    float sdb(vec2 p, vec2 b, float r){ vec2 d=abs(p)-b+r; return length(max(d,0.))+min(max(d.x,d.y),0.)-r; }
    void main(){
      vec2 p=(uv-.5)*uHalf*2.;
      float d=sdb(p,uHalf,uRad); float a=1.-smoothstep(-.004,.006,d); if(a<.01) discard;
      vec3 c;
      if(uBack>.5){ vec4 t=texture(uTex,vec2(uv.x,1.-uv.y)); c=mix(vec3(.03,.032,.04),t.rgb,t.a*.92); a*=1.; }
      else {
        vec3 t=texture(uTex,vec2(uv.x,1.-uv.y)).rgb;
        t=pow(t,vec3(.96));
        float gl=smoothstep(.0,.5,sin((uv.x*1.1+uv.y*.7)*3.4+uYaw*2.4))*.045;
        float edge=smoothstep(.0,-.05,d);
        c=t*(1.-.05*(1.-edge))+vec3(gl);
        c*=uFade;
      }
      o=vec4(c*uDim,a);
    }`);


  /* ---- backdrop: black-to-indigo gradient with a glowing glass orb (folded luminous ribbon inside) ---- */
  const SILK = prog(H + `void main(){ vec2 p=vec2(float((gl_VertexID<<1)&2), float(gl_VertexID&2)); gl_Position=vec4(p*2.-1.,0.,1.);} `,
    H + `uniform vec2 uRes; uniform float uT, uRot, uScroll, uAmt; uniform vec3 uOrb, uTint; uniform vec2 uMouse; out vec4 o;
    float h3(vec3 p){ p=fract(p*.3183099+.1); p*=17.; return fract(p.x*p.y*p.z*(p.x+p.y+p.z)); }
    float n3(vec3 x){ vec3 i=floor(x), f=fract(x); f=f*f*(3.-2.*f);
      return mix(mix(mix(h3(i),h3(i+vec3(1,0,0)),f.x),mix(h3(i+vec3(0,1,0)),h3(i+vec3(1,1,0)),f.x),f.y),
                 mix(mix(h3(i+vec3(0,0,1)),h3(i+vec3(1,0,1)),f.x),mix(h3(i+vec3(0,1,1)),h3(i+vec3(1,1,1)),f.x),f.y),f.z); }
    float fb3(vec3 p){ float a=.5,s=0.; for(int i=0;i<3;i++){ s+=a*n3(p); p=p*2.03+vec3(1.7,9.2,3.1); a*=.5; } return s/.875; }
    void main(){
      vec2 uv=gl_FragCoord.xy/uRes; float asp=uRes.x/uRes.y; float t=uT;
      /* gradient: near-black at the top, violet haze in the middle, deep indigo at the bottom */
      float y=clamp(uv.y+uScroll*.06,0.,1.);
      vec3 col=vec3(.004,.003,.016);
      col=mix(col,vec3(.05,.016,.22),smoothstep(.92,.38,y));
      col=mix(col,vec3(.13,.045,.60),smoothstep(.58,-.04,y));
      float hz=exp(-pow((y-.46-.05*sin(t*.23))*3.4,2.));
      col+=vec3(.21,.075,.62)*hz*(.30+.30*sin(uv.x*3.1+t*.17+uScroll*3.))*.55;
      col+=mix(vec3(.30,.14,.95),uTint,.4)*exp(-pow((uv.x-.5-uMouse.x*.15)*asp*1.5,2.))*smoothstep(.5,-.1,y)*.18;
      /* orb */
      vec2 p=(uv-uOrb.xy)*vec2(asp,1.)/uOrb.z; float d=length(p);
      float px=1.6/(uOrb.z*uRes.y);
      col+=mix(vec3(.26,.12,.95),uTint,.5)*exp(-max(d-1.,0.)*3.2)*.34*uAmt*step(1.,d);
      col+=mix(vec3(.5,.3,1.),uTint,.55)*exp(-max(d-1.,0.)*11.)*.30*uAmt*step(1.,d);
      if(d<1.+px){
        float z=sqrt(max(1.-d*d,0.)); vec3 n=vec3(p,z);
        float cs=cos(uRot), sn=sin(uRot); vec3 q=vec3(cs*n.x+sn*n.z,n.y,-sn*n.x+cs*n.z);
        float c2=cos(uRot*.55+.4), s2=sin(uRot*.55+.4); q=vec3(q.x,c2*q.y-s2*q.z,s2*q.y+c2*q.z);
        vec3 s=q*.82+vec3(uMouse*.2,t*.05);
        vec3 w=vec3(fb3(s+3.1),fb3(s+7.7),fb3(s+1.3));
        float f=fb3(s+.9*(w-.5)*2.+vec3(0.,0.,t*.03));
        vec3 navy=mix(vec3(.012,.016,.15),vec3(.05,.09,.60),smoothstep(-.4,.95,n.x*.5-n.y*.45+.45));
        float m=smoothstep(.50,.60,f);
        float edge=exp(-pow((f-.55)*15.,2.));
        float cy=clamp(smoothstep(.2,-.9,n.x)*.8+(1.-smoothstep(.55,.7,f))*.3,0.,1.);
        vec3 rib=mix(vec3(.90,.88,1.),mix(vec3(.52,.92,1.),uTint*.55+.45,.55),cy*.9)*(.70+.22*smoothstep(.5,.72,f));
        vec3 inn=mix(navy,rib,m);
        inn+=mix(vec3(.12,.50,1.),uTint,.55)*edge*.85+vec3(.65,.92,1.)*pow(edge,4.)*.4;
        inn*=mix(1.,.5,pow(1.-z,2.2));
        vec3 rimc=mix(mix(vec3(.42,.28,1.),uTint,.55),vec3(1.,.62,.95),clamp(.5-n.x*.45+n.y*.25,0.,1.));
        inn+=rimc*pow(1.-z,3.2)*1.15+vec3(.7,.6,1.)*smoothstep(.93,1.,d)*.35;
        inn+=pow(max(dot(n,normalize(vec3(-.45,.6,.65))),0.),48.)*.30;
        float a=1.-smoothstep(1.-px,1.+px,d);
        col=mix(col,inn*uAmt,a);
      }
      col*=1.-.30*smoothstep(.55,1.15,length((uv-.5)*vec2(asp*.8,1.)));
      o=vec4(col,1.);
    }`);
  const POST = prog(H + `out vec2 uv; void main(){ vec2 p=vec2(float((gl_VertexID<<1)&2), float(gl_VertexID&2)); uv=p; gl_Position=vec4(p*2.-1.,.9999,1.);} `,
    H + `in vec2 uv; uniform sampler2D uTex; uniform float uSeed; out vec4 o;
    float h(vec2 p){ return fract(sin(dot(p,vec2(12.9898,78.233))+uSeed)*43758.5453); }
    void main(){ vec3 c=texture(uTex,uv).rgb; c+=(h(gl_FragCoord.xy)+h(gl_FragCoord.xy+17.3)-1.)/255.*1.6; o=vec4(c,1.); }`);
  const bgTex = gl.createTexture(), bgFbo = gl.createFramebuffer(); let bgW = 2, bgH = 2;
  function sizeBg(w, h) {
    bgW = w; bgH = h; gl.bindTexture(gl.TEXTURE_2D, bgTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindFramebuffer(gl.FRAMEBUFFER, bgFbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, bgTex, 0); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /* ---------- geometry ---------- */
  function rrect(hw, hh, r, seg) {
    const pts = [], cs = [[hw - r, hh - r, 0], [-(hw - r), hh - r, Math.PI / 2], [-(hw - r), -(hh - r), Math.PI], [hw - r, -(hh - r), Math.PI * 1.5]];
    cs.forEach(([cx, cy, a0]) => { for (let i = 0; i <= seg; i++) { const a = a0 + (i / seg) * Math.PI / 2; pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r, Math.cos(a), Math.sin(a)]); } });
    return pts;
  }
  const PH = { hw: .965, hh: 2.05, d: .24, r: .40, b: .035, sw: .885, sh: 1.98, sr: .31 };
  function phoneMesh() {
    const o = rrect(PH.hw, PH.hh, PH.r, 14), n = o.length, inset = 1 - PH.b * 1.7 / PH.hw;
    const sx = 1 - PH.b * 1.7 / PH.hw, sy = 1 - PH.b * 1.7 / PH.hh, z0 = PH.d / 2;
    const ring = (s, z, nz, k) => o.map(p => [p[0] * (s ? sx : 1), p[1] * (s ? sy : 1), z, p[2] * k, p[3] * k, nz]);
    const rings = [ring(1, -z0, -.75, .65), ring(0, -z0 + PH.b, -.15, .98), ring(0, z0 - PH.b, .15, .98), ring(1, z0, .75, .65)];
    const v = [], idx = []; let b = 0;
    const pushRing = r => r.forEach(p => { const l = Math.hypot(p[3], p[4], p[5]); v.push(p[0], p[1], p[2], p[3] / l, p[4] / l, p[5] / l); });
    rings.forEach(pushRing);
    for (let k = 0; k < 3; k++) for (let i = 0; i < n; i++) { const j = (i + 1) % n, a = k * n + i, c = k * n + j, a2 = (k + 1) * n + i, c2 = (k + 1) * n + j; idx.push(a, c, c2, a, c2, a2); }
    // caps
    const capF = v.length / 6; v.push(0, 0, z0, 0, 0, 1); rings[3].forEach(p => v.push(p[0], p[1], p[2], 0, 0, 1));
    for (let i = 0; i < n; i++) idx.push(capF, capF + 1 + i, capF + 1 + (i + 1) % n);
    const capB = v.length / 6; v.push(0, 0, -z0, 0, 0, -1); rings[0].forEach(p => v.push(p[0], p[1], p[2], 0, 0, -1));
    for (let i = 0; i < n; i++) idx.push(capB, capB + 1 + (i + 1) % n, capB + 1 + i);
    return { v: new Float32Array(v), i: new Uint16Array(idx) };
  }

  function boxMesh() {
    const F = [[[1, 0, 0], [[.5, -.5, -.5], [.5, .5, -.5], [.5, .5, .5], [.5, -.5, .5]]], [[-1, 0, 0], [[-.5, -.5, .5], [-.5, .5, .5], [-.5, .5, -.5], [-.5, -.5, -.5]]],
      [[0, 1, 0], [[-.5, .5, -.5], [-.5, .5, .5], [.5, .5, .5], [.5, .5, -.5]]], [[0, -1, 0], [[-.5, -.5, .5], [-.5, -.5, -.5], [.5, -.5, -.5], [.5, -.5, .5]]],
      [[0, 0, 1], [[-.5, -.5, .5], [.5, -.5, .5], [.5, .5, .5], [-.5, .5, .5]]], [[0, 0, -1], [[.5, -.5, -.5], [-.5, -.5, -.5], [-.5, .5, -.5], [.5, .5, -.5]]]];
    const v = [], i = []; F.forEach(([n, q], k) => { q.forEach(p => v.push(p[0], p[1], p[2], n[0], n[1], n[2])); const b = k * 4; i.push(b, b + 1, b + 2, b, b + 2, b + 3); });
    return { v: new Float32Array(v), i: new Uint16Array(i) };
  }
  const bx = boxMesh(), vaoBox = gl.createVertexArray(); gl.bindVertexArray(vaoBox);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, bx.v, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, bx.i, gl.STATIC_DRAW);
  /* power and volume buttons on the right edge: [centre y, length] */
  const BUTTONS = [[1.18, .9], [.12, .58]];
  const ph = phoneMesh();
  const vaoPhone = gl.createVertexArray(); gl.bindVertexArray(vaoPhone);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, ph.v, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ph.i, gl.STATIC_DRAW);

  function quadVAO(hw, hh, z, flip) {
    const a = gl.createVertexArray(); gl.bindVertexArray(a);
    const d = new Float32Array([-hw, -hh, z, 0, 0, hw, -hh, z, 1, 0, -hw, hh, z, 0, 1, hw, hh, z, 1, 1]);
    if (flip) for (let i = 0; i < 4; i++) d[i * 5] *= -1;
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, d, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 20, 12);
    return a;
  }
  const vaoScreen = quadVAO(PH.sw, PH.sh, PH.d / 2 + .0016, false);
  const vaoBack = quadVAO(.62, .62, -PH.d / 2 - .0016, true);
  const vaoEmpty = gl.createVertexArray();


  function rng(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  const rnd = rng(20261212);
  const DUST = prog(H + `layout(location=0) in vec4 aD; uniform mat4 uVP; uniform float uCur, uT, uDpr; uniform vec3 uCam; out float vA;
    void main(){ vec3 W=vec3(uCur+aD.x+sin(uT*.25+aD.w*20.)*.5, aD.y+sin(uT*.3+aD.w*31.)*.4, aD.z); float d=length(W-uCam);
      gl_PointSize=clamp(90./d,1.,6.)*uDpr; vA=smoothstep(60.,8.,d)*(.35+.65*fract(aD.w*7.)); gl_Position=uVP*vec4(W,1.); }`,
    H + `in float vA; out vec4 o; void main(){ float r=length(gl_PointCoord-.5); float a=smoothstep(.5,0.,r)*vA; o=vec4(vec3(.78,.72,1.)*a*.8,1.); }`);
  const vaoDust = gl.createVertexArray(); gl.bindVertexArray(vaoDust);
  const dd = new Float32Array(260 * 4); for (let i = 0; i < 260; i++) dd.set([(rnd() - .5) * 30, -6 + rnd() * 14, -14 + rnd() * 24, rnd()], i * 4);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, dd, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 16, 0);

  /* ---------- textures & videos ---------- */
  const texScreen = gl.createTexture(), texLogo = gl.createTexture();
  function setup(tex) { gl.bindTexture(gl.TEXTURE_2D, tex); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); }
  setup(texScreen); setup(texLogo);
  gl.bindTexture(gl.TEXTURE_2D, texScreen); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([8, 10, 16, 255]));
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  [texScreen, texLogo].forEach(t => { gl.bindTexture(gl.TEXTURE_2D, t); if (aniso) gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8); });
  const base = canvas.dataset.base || '';
  const logo = new Image(); logo.onload = () => { gl.bindTexture(gl.TEXTURE_2D, texLogo); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, logo); gl.generateMipmap(gl.TEXTURE_2D); }; logo.src = base + 'img/logo.webp';

  const VIDS = ['replay', 'trade', 'tools', 'blind'];
  const vids = VIDS.map(name => {
    const v = document.createElement('video'); v.muted = true; v.loop = true; v.playsInline = true; v.preload = 'auto'; v.crossOrigin = 'anonymous';
    v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
    const w = document.createElement('source'); w.src = base + `media/${name}.webm`; w.type = 'video/webm; codecs=vp9';
    const m = document.createElement('source'); m.src = base + `media/${name}.mp4`; m.type = 'video/mp4';
    v.append(w, m);
    const p = new Image(); p.src = base + `img/${name === 'tools' ? 'tools' : name}-poster.jpg`; p.decoding = 'async';
    const o = { v, p, fresh: false, name };
    if ('requestVideoFrameCallback' in v) { const cb = () => { o.fresh = true; v.requestVideoFrameCallback(cb); }; v.requestVideoFrameCallback(cb); }
    return o;
  });
  let activeVid = -1, screenFade = 0, pendingPoster = null;
  function upload(src) {
    gl.bindTexture(gl.TEXTURE_2D, texScreen); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src); gl.generateMipmap(gl.TEXTURE_2D); } catch (e) { /* not ready */ }
  }
  function setVid(i) {
    if (i === activeVid) return;
    if (activeVid >= 0) vids[activeVid].v.pause();
    activeVid = i; screenFade = .25;
    const o = vids[i];
    const showPoster = () => { if (o.p.complete && o.p.naturalWidth) upload(o.p); else o.p.onload = () => activeVid === i && upload(o.p); };
    showPoster();
    if (!reduce) { try { o.v.currentTime = 0; } catch (e) { } const pr = o.v.play(); if (pr && pr.catch) pr.catch(() => { }); }
  }

  /* ---------- camera keys ---------- */
  // [t, cx,cy,cz, tx,ty,tz, fov, yaw, pitch, shiftX, shiftY, scale, vid]
  const K = [
    [0.00, 0.0, 0.2, 12.6, 0.0, 1.0, 0, 34, -0.16, 0.00, 0.00, 0.05, 0.001, 0],
    [0.03, 0.0, 0.3, 12.4, 0.0, 1.0, 0, 34, -0.12, 0.00, 0.00, 0.05, 0.001, 0],
    [0.10, 0.0, 0.8, 11.4, 0.0, 1.2, 0, 34, 0.00, 0.00, 0.00, 0.05, 1.00, 0],
    [0.22, -3.6, 1.2, 9.0, 0.0, 1.3, 0, 36, 0.30, 0.02, 0.26, 0.00, 1.00, 0],
    [0.34, -1.6, 2.4, 8.6, 0.0, 1.2, 0, 34, 0.10, -0.03, 0.26, 0.00, 1.00, 0],
    [0.44, 3.8, 1.0, 9.0, 0.0, 1.3, 0, 36, -0.32, 0.02, -0.26, 0.00, 1.00, 1],
    [0.54, 1.6, 0.4, 8.4, 0.0, 1.2, 0, 34, -0.10, 0.04, -0.26, 0.00, 1.00, 1],
    [0.63, -3.4, 0.9, 9.2, 0.0, 1.3, 0, 36, 0.32, 0.00, 0.26, 0.00, 1.00, 2],
    [0.74, -0.8, 1.8, 8.2, 0.0, 1.2, 0, 34, 0.06, -0.04, 0.26, 0.00, 1.00, 2],
    [0.81, 3.4, 1.2, 9.0, 0.0, 1.3, 0, 36, -0.30, 0.02, -0.26, 0.00, 1.00, 3],
    [0.90, 0.6, 2.2, 11.0, 0.0, 1.2, 0, 38, 0.00, -0.14, 0.00, 0.14, 0.86, 3],
    [1.00, 0.0, 3.0, 11.6, 0.0, 1.0, 0, 38, 0.00, -0.26, 0.00, 0.12, 0.80, 3],
  ];
  function cr(p0, p1, p2, p3, u) { const u2 = u * u, u3 = u2 * u; return .5 * ((2 * p1) + (-p0 + p2) * u + (2 * p0 - 5 * p1 + 4 * p2 - p3) * u2 + (-p0 + 3 * p1 - 3 * p2 + p3) * u3); }
  function sampleKeys(t) {
    t = clamp(t, 0, 1); let i = 0; while (i < K.length - 2 && t >= K[i + 1][0]) i++;
    const a = K[i], b = K[i + 1], u = clamp((t - a[0]) / (b[0] - a[0]), 0, 1), p0 = K[Math.max(i - 1, 0)], p3 = K[Math.min(i + 2, K.length - 1)];
    const o = []; for (let k = 1; k < 13; k++) o.push(cr(p0[k], a[k], b[k], p3[k], u));
    o.push(u < .5 ? a[13] : b[13]); return o;
  }

  /* ---------- accent colour that follows the story ---------- */
  const IND = [.35, .45, 1], MINT = [.17, .83, .64], MAG = [.80, .45, 1], ROSE = [1, .37, .54];
  const TINTS = [[0, IND], [.12, IND], [.30, IND], [.40, MINT], [.52, MINT], [.60, MAG], [.72, MAG], [.80, ROSE], [.88, ROSE], [.96, IND], [1, IND]];
  function tintAt(t) {
    t = clamp(t, 0, 1); let i = 0; while (i < TINTS.length - 2 && t >= TINTS[i + 1][0]) i++;
    const a = TINTS[i], b = TINTS[i + 1], k = ease(clamp((t - a[0]) / (b[0] - a[0]), 0, 1));
    return [lerp(a[1][0], b[1][0], k), lerp(a[1][1], b[1][1], k), lerp(a[1][2], b[1][2], k)];
  }
  const tint = new Float32Array(IND);

  /* ---------- state ---------- */
  const q = new URLSearchParams(location.search);
  const state = { target: q.has('p') ? +q.get('p') : 0, p: q.has('p') ? +q.get('p') : 0, mx: 0, my: 0, sx: 0, sy: 0, hud: null, time: 0, dim: 1 };
  const storyEl = document.getElementById('story');
  function readScroll() {
    if (mode !== 'story' || !storyEl) return;
    const r = storyEl.getBoundingClientRect(), span = r.height - innerHeight;
    state.target = clamp(-r.top / span, 0, 1);
    state.visible = r.bottom > -50;
  }
  if (!q.has('p')) { addEventListener('scroll', readScroll, { passive: true }); readScroll(); }
  addEventListener('pointermove', e => { state.mx = e.clientX / innerWidth * 2 - 1; state.my = e.clientY / innerHeight * 2 - 1; }, { passive: true });

  let W = 0, Hh = 0;
  const QUALITY = [{ dpr: 2, bg: 1 }, { dpr: 1.6, bg: .8 }, { dpr: 1.25, bg: .62 }, { dpr: 1, bg: .46 }];
  let qLevel = 0, ema = 16, qClock = 0;
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, QUALITY[qLevel].dpr), cw = canvas.clientWidth, ch = canvas.clientHeight;
    let s = dpr; if (cw * ch * s * s > 9e6) s = Math.sqrt(9e6 / (cw * ch));
    W = Math.max(2, Math.round(cw * s)); Hh = Math.max(2, Math.round(ch * s));
    if (canvas.width !== W || canvas.height !== Hh) { canvas.width = W; canvas.height = Hh; }
  }
  addEventListener('resize', resize); resize();

  /* ---------- frame ---------- */
  let last = performance.now(), idle = 0, seed = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    const rawDt = (now - last) / 1000, dt = Math.min(.05, rawDt); last = now; state.time += dt;
    if (rawDt < .5 && !document.hidden) { ema += (rawDt * 1000 - ema) * .06; qClock += rawDt; if (qClock > 2 && ema > 36 && qLevel < QUALITY.length - 1) { qLevel++; qClock = 0; ema = 20; resize(); } }
    if (document.hidden) return;
    if (mode === 'story' && state.visible === false) return;
    state.sx += (state.mx - state.sx) * (1 - Math.exp(-dt * 3)); state.sy += (state.my - state.sy) * (1 - Math.exp(-dt * 3));
    state.p += (state.target - state.p) * (reduce ? 1 : 1 - Math.exp(-dt * 5.5));
    const asp = W / Hh, portrait = asp < .85;

    let kp, t = state.p;
    if (mode === 'story') kp = sampleKeys(t);
    else {
      idle = reduce ? 4 : idle + dt; const a = idle * .12; t = (idle * .02) % 1;
      if (mode === 'phone') kp = [Math.sin(a) * 2.6, 1.2 + Math.sin(a * .7) * .4, 9.4, 0, 1.2, 0, 34, Math.sin(a) * .35, 0, portrait ? 0 : .22, portrait ? .16 : 0, 1, 2];
      else kp = [0, 0, 9, 0, 0, 0, 40, 0, 0, 0, 0, 0, 1];
    }
    let [cx, cy, cz, tx, ty, tz, fov, yaw, pitch, shx, shy, sc, vid] = kp;
    if (portrait && mode === 'story') shy = t < .1 ? .18 : (t > .88 ? .20 : .20), shx = 0;
    cx += state.sx * .45; cy += -state.sy * .3; yaw += state.sx * .12; pitch += state.sy * .05;
    const px = 0, py = 1.2 + (reduce ? 0 : Math.sin(state.time * .9) * .06), pz = 0;
    const eye = [px + cx, cy, pz + cz], tgt = [px + tx, ty, pz + tz];
    const fovEff = portrait ? 2 * Math.atan(Math.tan(fov * Math.PI / 360) * Math.min(2.4, .98 / asp)) : fov * Math.PI / 180;
    const P = M.persp(fovEff, asp, .1, 80, -shx * 2, -shy * 2), V = M.look(eye, tgt, [0, 1, 0]), VP = M.mul(P, V);

    { const tg = mode === 'story' ? tintAt(t) : tintAt((state.time * .03) % 1); const kk = 1 - Math.exp(-dt * 3.5); for (let q2 = 0; q2 < 3; q2++) tint[q2] += (tg[q2] - tint[q2]) * kk; }
    if (mode !== 'ambient') setVid(clamp(Math.round(vid), 0, 3));
    if (mode !== 'ambient' && activeVid >= 0) {
      const o = vids[activeVid];
      if (o.v.readyState >= 2 && !o.v.paused && (o.fresh || !('requestVideoFrameCallback' in o.v))) { upload(o.v); o.fresh = false; }
      screenFade = Math.min(1, screenFade + dt * 4);
    }

    /* backdrop to small buffer */
    const bw = Math.max(2, Math.round(Math.min(W, 1100) * QUALITY[qLevel].bg)), bh = Math.max(2, Math.round(bw / asp));
    if (bw !== bgW || bh !== bgH) sizeBg(bw, bh);
    const tt = reduce ? 3 : state.time;
    gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.depthMask(false);
    gl.bindFramebuffer(gl.FRAMEBUFFER, bgFbo); gl.viewport(0, 0, bgW, bgH);
    gl.useProgram(SILK.p); gl.bindVertexArray(vaoEmpty);
    const scrollOff = mode === 'story' ? state.p : t;
    // where the phone sits on screen: the orb stays centred behind it, so it tracks every camera move
    const cp = [VP[0] * px + VP[4] * py + VP[8] * pz + VP[12], VP[1] * px + VP[5] * py + VP[9] * pz + VP[13], VP[3] * px + VP[7] * py + VP[11] * pz + VP[15]];
    const gx = clamp(.5 + .5 * cp[0] / cp[2], -.5, 1.5), gy = clamp(.5 + .5 * cp[1] / cp[2], -.5, 1.5);
    let ox = gx, oy = gy, orad = .30, oamt = .85;
    if (mode === 'story') {
      const hw = 1 - ease(clamp((t - .02) / .10, 0, 1));
      ox = lerp(gx, .5, hw); oy = lerp(gy, portrait ? .255 : .27, hw); orad = lerp(.30, .25, hw); oamt = lerp(.85, 1, hw);
    } else if (mode === 'ambient' || (mode === 'phone' && portrait)) { ox = .5 + .26 * Math.sin(tt * .11) ; ox = portrait ? .5 : .76 + .03 * Math.sin(tt * .2); oy = portrait ? .20 : .63 + .02 * Math.cos(tt * .17); orad = portrait ? .2 : .2; oamt = portrait ? .8 : .95; }
    if (mode === 'story') { const fw = ease(clamp((t - .84) / .12, 0, 1)); orad = lerp(orad, .23, fw); oy += .035 * fw; }
    orad = Math.min(orad, .46 * asp);
    gl.uniform2f(SILK.u.uRes, bgW, bgH); gl.uniform1f(SILK.u.uT, tt);
    gl.uniform3f(SILK.u.uOrb, ox, oy, orad); gl.uniform1f(SILK.u.uAmt, oamt);
    gl.uniform1f(SILK.u.uRot, scrollOff * 9.5 + tt * .16 + state.sx * .5);
    gl.uniform3fv(SILK.u.uTint, tint);
    gl.uniform1f(SILK.u.uScroll, scrollOff); gl.uniform2f(SILK.u.uMouse, state.sx, -state.sy);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, W, Hh);
    gl.useProgram(POST.p); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, bgTex); gl.uniform1i(POST.u.uTex, 1); gl.uniform1f(POST.u.uSeed, (seed = (seed + .37) % 50));
    gl.drawArrays(gl.TRIANGLES, 0, 3); gl.activeTexture(gl.TEXTURE0);

    gl.enable(gl.DEPTH_TEST); gl.clear(gl.DEPTH_BUFFER_BIT); gl.depthMask(true); gl.depthFunc(gl.LEQUAL);
    if (mode !== 'ambient' && !(mode === 'phone' && portrait)) {
      const dim = 1;
      gl.enable(gl.CULL_FACE); gl.cullFace(gl.BACK);
      const Mm = M.model(px, py, pz, yaw, pitch, Math.max(.001, sc));
      gl.useProgram(PHONE.p); gl.bindVertexArray(vaoPhone);
      gl.uniformMatrix4fv(PHONE.u.uVP, false, VP); gl.uniformMatrix4fv(PHONE.u.uM, false, Mm); gl.uniform3fv(PHONE.u.uCam, eye); gl.uniform3fv(PHONE.u.uTint, tint); gl.uniform1f(PHONE.u.uDim, dim);
      gl.drawElements(gl.TRIANGLES, ph.i.length, gl.UNSIGNED_SHORT, 0);
      gl.bindVertexArray(vaoBox);
      BUTTONS.forEach(([by, bl]) => {
        const L = new Float32Array([.07, 0, 0, 0, 0, bl, 0, 0, 0, 0, .13, 0, PH.hw + .004, by, 0, 1]);
        gl.uniformMatrix4fv(PHONE.u.uM, false, M.mul(Mm, L)); gl.drawElements(gl.TRIANGLES, bx.i.length, gl.UNSIGNED_SHORT, 0);
      });
      gl.disable(gl.CULL_FACE); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(SCREEN.p); gl.uniformMatrix4fv(SCREEN.u.uVP, false, VP); gl.uniformMatrix4fv(SCREEN.u.uM, false, Mm);
      gl.uniform1f(SCREEN.u.uFade, screenFade); gl.uniform1f(SCREEN.u.uYaw, yaw); gl.uniform1f(SCREEN.u.uDim, dim);
      gl.uniform2f(SCREEN.u.uHalf, PH.sw, PH.sh); gl.uniform1f(SCREEN.u.uRad, PH.sr); gl.uniform1i(SCREEN.u.uTex, 0);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texScreen); gl.uniform1f(SCREEN.u.uBack, 0);
      gl.bindVertexArray(vaoScreen); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.bindTexture(gl.TEXTURE_2D, texLogo); gl.uniform1f(SCREEN.u.uBack, 1); gl.uniform2f(SCREEN.u.uHalf, .62, .62); gl.uniform1f(SCREEN.u.uRad, .16);
      gl.bindVertexArray(vaoBack); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE); gl.depthMask(false);
    gl.useProgram(DUST.p); gl.bindVertexArray(vaoDust);
    gl.uniformMatrix4fv(DUST.u.uVP, false, VP); gl.uniform1f(DUST.u.uCur, 0); gl.uniform1f(DUST.u.uT, state.time); gl.uniform1f(DUST.u.uDpr, W / canvas.clientWidth); gl.uniform3fv(DUST.u.uCam, eye);
    gl.drawArrays(gl.POINTS, 0, 260);
    gl.disable(gl.BLEND);
    announce();
  }
  window.FX = Object.assign(window.FX || {}, { mode, set(p) { state.target = state.p = p; }, state });
  document.documentElement.classList.add('gl-ok');
  let announced = false; const announce = () => { if (!announced) { announced = true; requestAnimationFrame(() => dispatchEvent(new Event('fx:ready'))); } };
  requestAnimationFrame(frame);
})();
