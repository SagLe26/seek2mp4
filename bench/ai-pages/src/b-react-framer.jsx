
import React, { useState, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { motion } from 'framer-motion';

function App() {
  const [phase, setPhase] = useState(0);
  useEffect(() => {
    const t1 = setTimeout(() => setPhase(1), 1000);
    const t2 = setTimeout(() => setPhase(2), 3000);
    const t3 = setTimeout(() => setPhase(3), 5000);
    return () => { clearTimeout(t1); clearTimeout(t2); clearTimeout(t3); };
  }, []);
  const targetX = [100, 700, 1200, 1600][phase];
  return (
    <div style={{ position: 'relative', width: 1920, height: 1080, background: '#111827' }}>
      <div id="ind" style={{ position: 'absolute', left: 50, top: 50, width: 120, height: 120, background: phase >= 1 ? 'rgb(0, 255, 0)' : 'rgb(255, 0, 0)' }} />
      <div id="label" style={{ position: 'absolute', left: 200, top: 70, fontSize: 48, fontWeight: 'bold', color: '#fff' }}>
        React + Framer Motion (phase {phase})
      </div>
      <motion.div
        initial={{ x: 100 }}
        animate={{ x: targetX }}
        transition={{ type: 'spring', stiffness: 120, damping: 14 }}
        style={{ position: 'absolute', top: 440, width: 160, height: 160, borderRadius: 20, background: '#ec4899' }}
      />
      <motion.div
        animate={{ x: [100, 1600] }}
        transition={{ duration: 6, ease: 'linear' }}
        style={{ position: 'absolute', top: 700, width: 120, height: 120, background: '#22d3ee' }}
      />
    </div>
  );
}
createRoot(document.getElementById('root')).render(<App />);
