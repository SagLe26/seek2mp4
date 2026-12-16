
import * as THREE from 'three';
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x111827);
const camera = new THREE.PerspectiveCamera(45, 1920 / 1080, 0.1, 100);
camera.position.z = 8;
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setSize(1920, 1080);
document.body.appendChild(renderer.domElement);

const light = new THREE.DirectionalLight(0xffffff, 2.5);
light.position.set(3, 5, 5);
scene.add(light);
scene.add(new THREE.AmbientLight(0x404060, 1.0));

const geo = new THREE.BoxGeometry(1.8, 1.8, 1.8);
const mat = new THREE.MeshStandardMaterial({ color: 0x3b82f6 });
const cube = new THREE.Mesh(geo, mat);
scene.add(cube);

// Add 100 orbiting spheres for workload
const spheres = [];
const sGeo = new THREE.SphereGeometry(0.15, 12, 12);
for (let i = 0; i < 100; i++) {
  const sMat = new THREE.MeshStandardMaterial({ color: (i * 2654435) & 0xffffff });
  const m = new THREE.Mesh(sGeo, sMat);
  m.userData = { angle: (i / 100) * Math.PI * 2, radius: 2.2 + (i % 5) * 0.5, speed: 0.5 + (i % 7) * 0.2 };
  scene.add(m);
  spheres.push(m);
}

const clock = new THREE.Clock();
let elapsed = 0;
const ind = document.getElementById('ind');
function animate() {
  requestAnimationFrame(animate);
  const dt = clock.getDelta();
  elapsed += dt;
  cube.rotation.x += dt * 1.2;
  cube.rotation.y += dt * 1.8;
  cube.position.x = -4 + (elapsed / 6) * 8;
  for (const m of spheres) {
    const a = m.userData.angle + elapsed * m.userData.speed;
    m.position.set(Math.cos(a) * m.userData.radius, Math.sin(a) * m.userData.radius * 0.6, Math.sin(a * 2) * 1.2);
  }
  if (elapsed >= 1.0) ind.style.background = 'rgb(0, 255, 0)';
  renderer.render(scene, camera);
}
animate();
