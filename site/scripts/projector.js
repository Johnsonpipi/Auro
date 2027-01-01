import { mechanics, glassFallback } from './mechanism.js?v=fcbc62c5';
import { createMirror } from './optics.js?v=0d6799db';
import { setupProjection } from './scatter.js?v=0b8fb4ec';

import { createRehearsal } from './rehearsal.js?v=8fda89d3';
const hero = document.querySelector('.hero');
const frame = hero.querySelector('.hero-frame');
const intro = hero.querySelector('.hero-copy');
const machine = hero.querySelector('.machine');
let globe = machine.querySelector('.orb');
const viewer = document.getElementById('viewer');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const paint = mechanics(machine.querySelector('.mechanics'));
// Prefer a static lens to a missing illustration if graphics initialization fails.
function replaceCanvas(element) {
  const replacement = element.cloneNode(false);
  element.replaceWith(replacement);
  return replacement;
}

let visible = true;
let reflection;
let elapsed = 0, lastPaint = 0, animation;
let mouseX = 0, mouseY = 0, hover = 0, x = 0, y = 0, focus = 0;
function animate(now) {
  const dt = Math.min(Math.max(now-lastPaint,0),65)/1000;
  if (!lastPaint || dt >= .029 || reduced.matches) {
    if (!reduced.matches) elapsed += dt;
    lastPaint = now;
    const easing = 1-Math.exp(-dt*7);
    x += (mouseX-x)*easing;
    y += (mouseY-y)*easing;
    focus += (hover-focus)*easing;
    paint(elapsed,focus);
    reflection?.(elapsed,x,y,focus);
  }
  if (!reduced.matches && visible && viewer.hidden && !document.hidden) animation = requestAnimationFrame(animate);
}
function syncAnimation() {
  cancelAnimationFrame(animation);
  lastPaint = 0;
  if (visible && viewer.hidden && !document.hidden && !hero.classList.contains('in-pieces')) {
    animation = requestAnimationFrame(animate);
  }
}

new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting;
  syncAnimation();
}, {rootMargin: '64px'}).observe(frame);
reduced.addEventListener('change',syncAnimation);
document.addEventListener('visibilitychange',syncAnimation);
machine.addEventListener('pointermove', event => {
  const rect = machine.getBoundingClientRect();
  mouseX = 2*(event.clientX-rect.left)/rect.width - 1;
  mouseY = 2*(event.clientY-rect.top)/rect.height - 1;
  hover = 1;
});
machine.addEventListener('pointerleave', () => { mouseX = mouseY = hover = 0; });

function bindGlobeEvents(canvas) {
  canvas.addEventListener('webglcontextlost', event => {event.preventDefault(); reflection = null;});
  canvas.addEventListener('webglcontextrestored', setupMirror);
}

async function setupMirror() {
  try {
    const sky = new Image();
    sky.src = new URL('../assets/art/alps.webp', import.meta.url);
    await sky.decode();
    reflection = createMirror(globe,sky);
    if (!reflection) glassFallback(globe);
  } catch {
    globe = replaceCanvas(globe);
    bindGlobeEvents(globe);
    glassFallback(globe);
  }
  syncAnimation();
}
bindGlobeEvents(globe);
setupMirror();
setupProjection(hero, machine, () => reflection?.(elapsed,x,y,focus), syncAnimation);

let opener = machine, savedTop = 0;
const show = createRehearsal(viewer, leave);
const launchers = [machine, ...document.querySelectorAll('.start-talk, [data-try-talk]')];
function enter(button) {
  opener = button;
  savedTop = scrollY;
  const bounds = frame.getBoundingClientRect();
  if (opener !== machine || !hero.classList.contains('tracking')) window.scrollTo({top:0, behavior:'instant'});
  else if (bounds.top < 0) window.scrollBy({top:bounds.top, behavior:'instant'});

  if (!viewer.hidden) {
    viewer.focus({preventScroll:true});
    return;
  }
  hero.classList.add('playing');
  const orb = machine.querySelector('.orb').getBoundingClientRect();
  viewer.hidden = false;
  const box = viewer.getBoundingClientRect();
  const cx = orb.left + orb.width/2 - box.left;
  const cy = orb.top + orb.height/2 - box.top;
  for (const el of launchers) el.setAttribute('aria-expanded','true');
  intro.inert = true;
  machine.inert = true;
  viewer.getAnimations().forEach(a => a.cancel());
  if (!reduced.matches && opener === machine) {
    viewer.animate([
      {clipPath: 'circle(0px at '+cx+'px '+cy+'px)'},
      {clipPath: 'circle('+ Math.hypot(box.width,box.height) +'px at '+cx+'px '+cy+'px)'}
    ],{duration:790,easing:'cubic-bezier(.75,0,.29,1)'});
  }
  syncAnimation();
  show.start();
}
function leave() {
  if (viewer.hidden) return;
  show.stop();
  viewer.getAnimations().forEach(a => a.cancel());
  hero.classList.remove('playing');
  intro.inert = false;
  machine.inert = false;
  for (const el of launchers) el.setAttribute('aria-expanded','false');
  viewer.hidden = true;
  syncAnimation();
  if (opener !== machine) {
    window.scrollTo({top:savedTop,behavior:'instant'});
  } else if (!reduced.matches) {
    frame.animate([{opacity:.24,scale:1.04},{opacity:1,scale:1}],{duration:450,easing:'ease-out'});
  }
  opener.focus({preventScroll:true});
  const url = new URL(location.href);
  if (url.searchParams.get('demo') === 'rehearsal') {
    url.searchParams.delete('demo');
    history.replaceState(history.state,'',url);
  }
}
for (const button of launchers) {
  button.disabled = false;
  button.setAttribute('aria-expanded','false');
  button.addEventListener('click', () => enter(button));
}
if (new URLSearchParams(location.search).get('demo') === 'rehearsal' && !location.hash) {
  enter(machine);
}
