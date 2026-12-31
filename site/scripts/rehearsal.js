import { slides } from './example.js?v=a6e5e604';

const en = document.documentElement.lang === 'en';
const local = (zh, english) => en ? english : zh;
const deck = slides.map(s => ({...s[en ? 'en' : 'zh'], seconds:s.seconds, art:s.art}));
const plan = deck.reduce((sum,slide) => sum + slide.seconds,0);
const pad = n => String(n).padStart(2,'0');
const clock = sec => pad(Math.floor(sec/60)) + ':' + pad(Math.floor(sec%60));
const clamp = (n,low,high) => Math.max(low,Math.min(high,n));

export function createRehearsal(viewer, exit) {
  const get = selector => viewer.querySelector(selector);
  const frames = get('.frames');
  const title = get('.slide-copy h2');
  const subtitle = get('.slide-copy p');
  const back = get('[data-back]');
  const forward = get('[data-forward]');
  const note = get('.speaker-note');
  const timer = get('.note-clock');
  timer.dataset.overtime = local('超时','Over time');
  const time = get('.used');
  const limit = get('.limit');
  const track = get('.pace-track i');
  const lines = get('.note-lines');
  const grip = get('.grip');
  const recap = get('.recap');
  const tools = get('.player-tools');
  const paging = get('.page-turn');
  const stage = get('.deck');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const images = [];
  let index = 0, line = -1, mode = 'script';
  let active = false, paused = false, onScreen = false, manual = false;
  let started = null, interval, usage;
  let drag, swipe;
  const lastPage = () => index === deck.length-1;

  function loadImages() {
    if (images.length) return;
    for (const slide of deck) {
      const image = new Image(1672,941);
      image.alt = slide.alt;
      image.decoding = 'async';
      image.src = new URL('../assets/demo/' + slide.art + '.webp',import.meta.url);
      images.push(image);
      frames.append(image);
    }
  }

  function markLine(next) {
    if (line === next || !lines.children[next]) return;
    line = next;
    [...lines.children].forEach((el,i) => el.setAttribute('aria-pressed',String(i === line)));
    // Keep the active sentence in the floating window without scrolling the page.
    const focused = lines.children[line];
    const top = focused.offsetTop;
    const bottom = top + focused.offsetHeight;
    if (top < lines.scrollTop || bottom > lines.scrollTop + lines.clientHeight) {
      lines.scrollTop = top - Math.max(0,(lines.clientHeight - focused.offsetHeight)/2);
    }
  }

  function paintClock() {
    const seconds = usage[index] / 1000;
    const budget = deck[index].seconds;
    const fraction = Math.min(1, seconds/budget);
    const current = clock(seconds);
    if (time.textContent !== current) time.textContent = current;
    track.style.transform = 'scaleX(' + fraction + ')';
    note.classList.toggle('over', seconds >= budget);
    const count = lines.childElementCount;
    if (!manual) markLine(Math.min(count-1,Math.floor(fraction * count)));
  }
  function tick() {
    const now = performance.now();
    if (started !== null) {
      usage[index] += now - started;
      started = now;
    }
    paintClock();
  }
  // Accumulate actual time per slide, including return visits. Pausing the page
  // or opening a dialog must not count toward the speaker's time.
  function sync() {
    if (started !== null) tick();
    clearInterval(interval);
    const running = active && !paused && onScreen && !document.hidden &&
      !document.querySelector('dialog[open]') && !document.documentElement.classList.contains('menu-open');
    started = running ? performance.now() : null;
    if (running) interval = setInterval(tick, 200);
    timer.classList.toggle('paused',paused);
    const action = paused ? local('继续计时','Resume timer') : local('暂停计时','Pause timer');
    timer.setAttribute('aria-label', action);
    timer.title = action + local('（本页用时 / 计划）',' (elapsed / planned for this slide)');
  }
  function togglePause() {
    paused = !paused;
    sync();
  }

  function renderNotes() {
    line = -1;
    manual = false;
    for (const button of note.querySelectorAll('[data-mode]')) {
      button.setAttribute('aria-pressed', String(mode === button.dataset.mode));
    }
    lines.replaceChildren(...deck[index][mode].map((sentence,i) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.number = pad(i+1);
      button.textContent = sentence;
      button.addEventListener('click',() => {
        manual = line !== i || !manual;
        if (manual) markLine(i);
        else paintClock();
      });
      return button;
    }));
    lines.scrollTop = 0;
    paintClock();
  }

  function showSlide(next) {
    if (next < 0 || next >= deck.length) return;
    if (started !== null) tick();
    index = next;
    const slide = deck[index];
    images.forEach((img,i) => {
      img.classList.toggle('shown',i === index);
      img.setAttribute('aria-hidden',String(i !== index));
    });
    title.textContent = slide.title;
    subtitle.textContent = slide.subtitle;
    limit.textContent = '/ ' + clock(slide.seconds);
    get('.folio').textContent = pad(index+1) + ' / ' + pad(deck.length);
    back.disabled = index === 0;
    forward.querySelector('span').textContent = lastPage() ? local('结束排练','Finish') : local('下一页','Next');
    forward.setAttribute('aria-label',forward.querySelector('span').textContent);
    renderNotes();
    // A page turn can remove the focused cue or disable the Back button.
    if (!viewer.contains(document.activeElement)) viewer.focus({preventScroll:true});
    if (!reduced.matches) {
      get('.slide-copy').animate([{opacity:0,transform:'translateY(12px)'},{opacity:1,transform:'translateY(0)'}],
        {duration:480,easing:'ease-out'});
    }
  }

  function setView(view) {
    const audience = view === 'audience';
    viewer.classList.toggle('audience',audience);
    note.inert = audience;
    note.setAttribute('aria-hidden',String(audience));
    for (const button of viewer.querySelectorAll('[data-view]')) {
      button.setAttribute('aria-pressed',String(button.dataset.view === view));
    }
  }

  function finish() {
    active = false;
    sync();
    const used = usage.map(ms => Math.round(ms / 1000));
    const total = used.reduce((a,b) => a+b,0);
    const measured = clock(total);
    get('.total-time').textContent = local('总用时 ' + measured + '，计划 ' + clock(plan),
      measured + ' elapsed, ' + clock(plan) + ' planned');
    get('tbody').replaceChildren(...deck.map((slide,i) => {
      const row = document.createElement('tr');
      for (const value of [slide.title,clock(slide.seconds),clock(used[i])]) {
        row.insertCell().textContent = value;
      }
      row.classList.toggle('over', used[i] > slide.seconds);
      return row;
    }));
    viewer.classList.add('complete');
    stage.setAttribute('aria-hidden','true');
    recap.hidden = false;
    recap.scrollTop = 0;
    get('.recap h2').focus({preventScroll:true});
  }

  function start() {
    loadImages();
    viewer.classList.remove('complete');
    stage.removeAttribute('aria-hidden');
    recap.hidden = true;
    paused = false;
    active = true;
    mode = 'script';
    usage = deck.map(() => 0);
    setView('speaker');
    resetPosition();
    showSlide(0);
    viewer.focus({preventScroll:true});
    sync();
  }
  function stop() {
    active = false;
    sync();
    drag = swipe = null;
  }

  function resetPosition() {
    note.style.removeProperty('left');
    note.style.removeProperty('top');
    note.style.removeProperty('bottom');
  }
  function position(x,y) {
    const maxX = viewer.clientWidth - note.offsetWidth - 8;
    const minY = tools.offsetTop + tools.offsetHeight + 6;
    const left = clamp(x,8,maxX);
    const pagerStart = paging.getBoundingClientRect().left - viewer.getBoundingClientRect().left;
    const besidePager = left + note.offsetWidth + 8 <= pagerStart || left >= pagerStart + paging.offsetWidth + 8;
    const maxY = (besidePager ? viewer.clientHeight : paging.offsetTop) - note.offsetHeight - 8;
    note.style.left = left + 'px';
    note.style.top = clamp(y,minY,maxY) + 'px';
    note.style.bottom = 'auto';
  }
  new ResizeObserver(() => {
    if (active && !drag && note.style.left) position(note.offsetLeft,note.offsetTop);
  }).observe(note);
  new ResizeObserver(resetPosition).observe(viewer);
  new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting && entry.intersectionRatio > .45;
    sync();
  },{threshold:[0,.46]}).observe(viewer);
  document.addEventListener('visibilitychange',sync);
  const overlays = new MutationObserver(sync);
  overlays.observe(document.documentElement,{attributes:true,attributeFilter:['class']});
  overlays.observe(document.body,{subtree:true,attributes:true,attributeFilter:['open']});

  get('[data-exit]').addEventListener('click',exit);
  get('[data-restart]').addEventListener('click',start);
  back.addEventListener('click',() => showSlide(index-1));
  forward.addEventListener('click',() => lastPage() ? finish() : showSlide(index+1));
  timer.addEventListener('click',togglePause);
  viewer.querySelectorAll('[data-view]').forEach(button =>
    button.addEventListener('click',() => setView(button.dataset.view)));
  note.querySelectorAll('[data-mode]').forEach(button =>
    button.addEventListener('click',() => {mode = button.dataset.mode;renderNotes();}));

  // Only the handle captures a drag. Elsewhere touch scrolling remains native.
  grip.addEventListener('pointerdown',e => {
    if (!e.isPrimary || e.button !== 0) return;
    grip.setPointerCapture(e.pointerId);
    drag = {x:e.clientX-note.offsetLeft,y:e.clientY-note.offsetTop};
  });
  grip.addEventListener('pointermove',e => {
    if (drag && grip.hasPointerCapture(e.pointerId)) position(e.clientX-drag.x,e.clientY-drag.y);
  });
  grip.addEventListener('lostpointercapture',() => {
    drag = null;
    if (document.activeElement === grip) viewer.focus({preventScroll:true});
  });
  grip.addEventListener('dblclick',resetPosition);
  stage.addEventListener('pointerdown',e => {
    if (!e.isPrimary || e.button !== 0) return;
    stage.setPointerCapture(e.pointerId);
    swipe={x:e.clientX,y:e.clientY};
    viewer.focus({preventScroll:true});
  });
  stage.addEventListener('pointerup', e => {
    if (!swipe || !stage.hasPointerCapture(e.pointerId)) return;
    const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y;
    if (Math.abs(dx) > Math.max(36,Math.abs(dy)*1.25)) showSlide(index-Math.sign(dx));
  });
  stage.addEventListener('lostpointercapture',() => {swipe=null;});
  viewer.addEventListener('keydown',e => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Escape') { exit(); return; }
    if (!active) return;
    if (e.target === grip) {
      const shift = {ArrowLeft:[-12,0],ArrowRight:[12,0],ArrowUp:[0,-12],ArrowDown:[0,12]}[e.key];
      if (shift) {
        e.preventDefault();
        position(note.offsetLeft+shift[0],note.offsetTop+shift[1]);
        return;
      }
      if (e.key === 'Enter') resetPosition();
    }
    const dest = {ArrowLeft:index-1,ArrowRight:index+1,Home:0,End:deck.length-1}[e.key];
    if (dest !== undefined) {
      e.preventDefault();
      if (dest !== index) showSlide(dest);
    } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !note.inert) {
      e.preventDefault();
      manual = true;
      markLine(clamp(line + (e.key === 'ArrowUp' ? -1 : 1),0,lines.childElementCount-1));
    } else if (e.key === ' ' && e.target === viewer) {
      e.preventDefault();
      if (!e.repeat) togglePause();
    }
  });
  return {start,stop};
}
