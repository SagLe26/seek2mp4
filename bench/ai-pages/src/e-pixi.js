
import { Application, Graphics } from 'pixi.js';

(async () => {
  const app = new Application();
  await app.init({ width: 1920, height: 1080, background: '#111827', antialias: true });
  document.body.appendChild(app.canvas);

  const particles = [];
  for (let i = 0; i < 200; i++) {
    const g = new Graphics();
    const color = Math.floor(Math.random() * 0xffffff);
    g.circle(0, 0, 8 + Math.random() * 14).fill(color);
    g.x = Math.random() * 1920;
    g.y = Math.random() * 1080;
    app.stage.addChild(g);
    particles.push({ g, vx: (Math.random() - 0.5) * 400, vy: (Math.random() - 0.5) * 400 });
  }

  let elapsedMs = 0;
  const ind = document.getElementById('ind');
  app.ticker.add((ticker) => {
    const dt = ticker.deltaMS / 1000;
    elapsedMs += ticker.deltaMS;
    if (elapsedMs >= 1000) ind.style.background = 'rgb(0, 255, 0)';
    for (const p of particles) {
      p.g.x += p.vx * dt;
      p.g.y += p.vy * dt;
      if (p.g.x < 0 || p.g.x > 1920) p.vx *= -1;
      if (p.g.y < 0 || p.g.y > 1080) p.vy *= -1;
    }
  });
})();
