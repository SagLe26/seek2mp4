
import { animate, createTimeline } from 'animejs';
const tl = createTimeline({ autoplay: true });
tl.add('#box', { translateX: [0, 1500], rotate: [0, 360], duration: 6000, ease: 'linear' }, 0);
tl.call(() => {
  document.getElementById('ind').style.background = 'rgb(0, 255, 0)';
}, 1000);
window.__animeTl = tl;
