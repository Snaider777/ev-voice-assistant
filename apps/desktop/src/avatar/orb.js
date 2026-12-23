// EV's default character: a living glass orb. A noise-displaced core changes colour, speed and amplitude with the
// assistant state, inside a fresnel shell with two orbiting rings and a small particle halo.

const LOOKS = Object.freeze({
  idle: { a: 0x22d3ee, b: 0x4f46e5, amp: 0.1, speed: 0.45, spin: 0.25, scale: 1, glow: 0.8 },
  listening: { a: 0x34d399, b: 0x0891b2, amp: 0.16, speed: 0.9, spin: 0.5, scale: 1.06, glow: 1.1 },
  processing: { a: 0xfbbf24, b: 0x7c3aed, amp: 0.22, speed: 1.5, spin: 1.9, scale: 0.96, glow: 1.1 },
  executing: { a: 0x38bdf8, b: 0x2563eb, amp: 0.18, speed: 1.9, spin: 2.8, scale: 1, glow: 1.2 },
  speaking: { a: 0x67e8f9, b: 0xdb2777, amp: 0.2, speed: 1.3, spin: 0.7, scale: 1.04, glow: 1.25 },
  paused: { a: 0x6366f1, b: 0x1e1b4b, amp: 0.04, speed: 0.15, spin: 0.08, scale: 0.9, glow: 0.45 },
});
const PARTICLES = 90;

const NOISE = /* glsl */ `
  vec3 h3(vec3 p){ p=vec3(dot(p,vec3(127.1,311.7,74.7)),dot(p,vec3(269.5,183.3,246.1)),dot(p,vec3(113.5,271.9,124.6))); return -1.0+2.0*fract(sin(p)*43758.5453); }
  float noise(vec3 p){ vec3 i=floor(p),f=fract(p),u=f*f*(3.0-2.0*f);
    return mix(mix(mix(dot(h3(i),f),dot(h3(i+vec3(1,0,0)),f-vec3(1,0,0)),u.x),mix(dot(h3(i+vec3(0,1,0)),f-vec3(0,1,0)),dot(h3(i+vec3(1,1,0)),f-vec3(1,1,0)),u.x),u.y),
               mix(mix(dot(h3(i+vec3(0,0,1)),f-vec3(0,0,1)),dot(h3(i+vec3(1,0,1)),f-vec3(1,0,1)),u.x),mix(dot(h3(i+vec3(0,1,1)),f-vec3(0,1,1)),dot(h3(i+vec3(1,1,1)),f-vec3(1,1,1)),u.x),u.y),u.z); }`;

export function createAvatar({ THREE, scene, camera, reducedMotion }) {
  const root = new THREE.Group();
  scene.add(root);
  camera.position.z = 6.4;

  const uniforms = {
    uTime: { value: 0 },
    uAmp: { value: 0.1 },
    uGlow: { value: 0.8 },
    uA: { value: new THREE.Color(LOOKS.idle.a) },
    uB: { value: new THREE.Color(LOOKS.idle.b) },
  };
  const core = new THREE.Mesh(
    new THREE.IcosahedronGeometry(0.92, 48),
    new THREE.ShaderMaterial({
      uniforms,
      vertexShader: `uniform float uTime; uniform float uAmp; varying float vN; varying vec3 vNormalV; varying vec3 vView; ${NOISE}
        void main(){ float n=noise(normal*1.6+uTime)+0.5*noise(normal*3.4-uTime*1.3); vN=n;
          vec4 mv=modelViewMatrix*vec4(position+normal*n*uAmp*1.6,1.0); vNormalV=normalize(normalMatrix*normal); vView=normalize(-mv.xyz); gl_Position=projectionMatrix*mv; }`,
      fragmentShader: `uniform vec3 uA; uniform vec3 uB; uniform float uGlow; varying float vN; varying vec3 vNormalV; varying vec3 vView;
        void main(){ float f=pow(1.0-max(dot(vNormalV,vView),0.0),2.2); float k=smoothstep(-0.55,0.55,vN+vNormalV.y*0.45);
          vec3 c=mix(uB,uA,k); c+=uA*f*uGlow; float s=pow(max(dot(reflect(-normalize(vec3(0.5,0.8,0.9)),vNormalV),vView),0.0),26.0); gl_FragColor=vec4(c+s*0.75,1.0);
          #include <colorspace_fragment>
        }`,
    }),
  );
  const shell = new THREE.Mesh(
    new THREE.SphereGeometry(1.24, 64, 48),
    new THREE.ShaderMaterial({
      uniforms,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: `varying vec3 vN; varying vec3 vV; void main(){ vec4 mv=modelViewMatrix*vec4(position,1.0); vN=normalize(normalMatrix*normal); vV=normalize(-mv.xyz); gl_Position=projectionMatrix*mv; }`,
      fragmentShader: `uniform vec3 uA; uniform float uGlow; varying vec3 vN; varying vec3 vV; void main(){ float f=pow(1.0-max(dot(vN,vV),0.0),3.0); gl_FragColor=vec4(uA,f*0.65*uGlow); }`,
    }),
  );
  root.add(core, shell);

  const ringMaterial = new THREE.MeshBasicMaterial({ color: LOOKS.idle.a, transparent: true, opacity: 0.55 });
  const rings = [1.42, 1.56].map((radius, i) => {
    const ring = new THREE.Mesh(new THREE.TorusGeometry(radius, 0.011, 8, 120, i === 0 ? Math.PI * 1.5 : Math.PI * 0.9), ringMaterial);
    ring.rotation.set(1.15 + i * 0.5, 0.35 - i * 0.8, 0);
    root.add(ring);
    return ring;
  });

  const positions = new Float32Array(PARTICLES * 3);
  for (let i = 0; i < PARTICLES; i++) {
    // Golden-angle spiral: evenly spread and deterministic.
    const y = 1 - (2 * (i + 0.5)) / PARTICLES;
    const r = Math.sqrt(1 - y * y);
    const radius = 1.4 + ((i * 37) % 10) * 0.03;
    positions.set([Math.cos(i * 2.39996) * r * radius, y * radius, Math.sin(i * 2.39996) * r * radius], i * 3);
  }
  const halo = new THREE.Points(
    new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(positions, 3)),
    new THREE.PointsMaterial({ color: 0xc7f5ff, size: 0.028, transparent: true, opacity: 0.6, depthWrite: false }),
  );
  root.add(halo);

  const colorA = new THREE.Color();
  const colorB = new THREE.Color();
  let look = LOOKS.idle;
  let state = "idle";
  let spin = LOOKS.idle.spin;
  let speed = LOOKS.idle.speed;
  let pulse = 0;
  const gaze = { x: 0, y: 0 };

  return {
    setState(next) {
      state = LOOKS[next] ? next : "idle";
      look = LOOKS[state];
    },
    trigger(name) {
      if (!reducedMotion || name === "eat") pulse = 1;
    },
    look(x, y) {
      gaze.x = x;
      gaze.y = y;
    },
    update(t, dt) {
      const k = 1 - Math.exp(-dt * 4);
      const motion = reducedMotion ? 0.15 : 1;
      spin += (look.spin - spin) * k;
      speed += (look.speed - speed) * k;
      pulse *= Math.exp(-dt * 3);
      const voice = state === "speaking" && !reducedMotion ? 0.09 * Math.abs(Math.sin(t * 9) * Math.sin(t * 3.7)) : 0;
      uniforms.uTime.value += dt * speed * motion;
      uniforms.uAmp.value += (look.amp + voice + pulse * 0.2 - uniforms.uAmp.value) * k * 2;
      uniforms.uGlow.value += (look.glow - uniforms.uGlow.value) * k;
      uniforms.uA.value.lerp(colorA.setHex(look.a), k);
      uniforms.uB.value.lerp(colorB.setHex(look.b), k);
      ringMaterial.color.copy(uniforms.uA.value);
      const breathe = 1 + Math.sin(t * 1.6) * 0.015 * motion + voice * 0.5 + pulse * 0.08;
      root.scale.setScalar(root.scale.x + (look.scale * breathe - root.scale.x) * k * 2);
      root.rotation.y += (gaze.x * 0.35 - root.rotation.y) * k;
      root.rotation.x += (-gaze.y * 0.25 - root.rotation.x) * k;
      rings[0].rotation.z += dt * spin * motion;
      rings[1].rotation.z -= dt * spin * 0.7 * motion;
      halo.rotation.y += dt * spin * 0.2 * motion;
    },
    dispose() {
      root.traverse((node) => {
        node.geometry?.dispose();
        node.material?.dispose();
      });
      scene.remove(root);
    },
  };
}
