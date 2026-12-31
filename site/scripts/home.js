(() => {
  const frame = document.querySelector('.hero-frame');
  const featureList = document.querySelector('.feature-list');
  const tabs = [...featureList.querySelectorAll('h3 button')];
  const mobile = matchMedia('(max-width:1023px)');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const clock = featureList.querySelector('.timing');
  const total = clock.querySelector('strong');
  const current = clock.querySelector('[data-slide-clock]');
  const progress = clock.querySelector('.progress');
  let timer;

  // Track the section under the header without changing the URL or taking over scrolling.
  const menu = document.querySelector('.menu');
  const otherLanguage = document.querySelector('.site-header .language-switch');
  const languageHome = otherLanguage.getAttribute('href');
  const chapters = [...menu.querySelectorAll('a[href^="#"]')].map(link => ({
    link, section: document.getElementById(link.hash.slice(1))
  })).filter(({section}) => section);
  let activeLink, pendingFrame;
  function trackSection(resized = false) {
    pendingFrame = 0;
    const line = Math.max(100, innerHeight * .36);
    // Keep the preceding marker during the whitespace between chapters.
    let link;
    for (const chapter of chapters) {
      const {section} = chapter;
      const rect = section.getBoundingClientRect();
      if (rect.top > line) break;
      link = chapter === chapters.at(-1) && rect.bottom <= line ? undefined : chapter.link;
    }
    if (link !== activeLink) {
      activeLink?.removeAttribute('aria-current');
      activeLink = link;
      link?.setAttribute('aria-current', 'location');
      otherLanguage.setAttribute('href', languageHome + (link?.hash || ''));
    } else if (!resized) return;
    if (!link || mobile.matches) return;
    const bounds = link.getBoundingClientRect();
    const arrow = link.querySelector('.glyph-down');
    const right = arrow ? arrow.getBoundingClientRect().left - 4 : bounds.right;
    menu.style.setProperty('--marker-x', bounds.left - menu.getBoundingClientRect().left + 'px');
    menu.style.setProperty('--marker-width', right - bounds.left + 'px');
  }
  window.addEventListener('scroll', () => {
    if (!pendingFrame) pendingFrame = requestAnimationFrame(() => trackSection());
  }, {passive: true});
  const layout = new ResizeObserver(() => trackSection(true));
  layout.observe(menu);
  for (const {section} of chapters) layout.observe(section);
  window.addEventListener('resize', () => trackSection(true));
  window.addEventListener('pageshow', () => trackSection(true));
  trackSection(true);

  // A fresh cross-language load can lose its fragment position when the sticky
  // hero is measured. Leave history restoration and user scrolling alone.
  const entryHash = location.hash;
  const entrySection = entryHash && document.getElementById(entryHash.slice(1));
  const navigation = performance.getEntriesByType('navigation')[0];
  if (entrySection && entrySection.matches('main > section') && (!navigation || navigation.type === 'navigate')) {
    window.addEventListener('load', () => {
      document.fonts.ready.then(() => requestAnimationFrame(() => {
        if (scrollY < 1 && location.hash === entryHash) {
          entrySection.scrollIntoView({ behavior: 'instant', block: 'start' });
        }
      }));
    }, { once: true });
  }

  function syncTimer() {
    clearInterval(timer);
    if (!clock.closest('.selected') || !featureList.classList.contains('in-view') || document.hidden) return;
    // A short, looping section of the opening slide of the one-minute rehearsal.
    let seconds = 8;
    const render = () => {
      const sec = String(seconds).padStart(2, '0');
      total.textContent = '00:' + sec;
      current.textContent = '00:' + sec;
      progress.style.setProperty('--elapsed', seconds / .6 + '%');
      seconds = seconds === 15 ? 0 : seconds + 1;
    };
    render();
    if (!reduced.matches) timer = setInterval(render, 1000);
  }
  reduced.addEventListener('change', syncTimer);
  document.addEventListener('visibilitychange', syncTimer);

  function select(tab) {
    if (tab.getAttribute('aria-expanded') === 'true') return;
    const before = tab.getBoundingClientRect().top;
    const forward = tabs.indexOf(tab) > tabs.findIndex(button => button.getAttribute('aria-expanded') === 'true');
    featureList.classList.add('switching');
    featureList.style.setProperty('--focus-x', forward ? '30%' : '70%');
    for (const item of tabs) {
      item.setAttribute('aria-expanded', String(item === tab));
      item.closest('li').classList.toggle('selected', item === tab);
    }
    syncTimer();
    // Collapsing the inline preview above a mobile button must not move it off screen.
    if (mobile.matches) {
      const after = tab.getBoundingClientRect().top;
      const header = document.querySelector('.site-header').offsetHeight;
      window.scrollBy({top: after - Math.max(header, Math.min(before, innerHeight * .4)), behavior: 'instant'});
    }
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', e => {
      const next = { ArrowUp: i-1, ArrowDown: i+1, Home: 0, End: tabs.length-1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      tabs[(next + tabs.length) % tabs.length].focus();
    });
  });
  new IntersectionObserver(([entry]) => {
    featureList.classList.toggle('in-view', entry.isIntersecting);
    syncTimer();
  }).observe(featureList);

  function preparePreview(stage) {
    const views = stage.querySelector('.preview-switch');
    const note = stage.querySelector('.preview-note');
    const buttons = [...views.querySelectorAll('button')];
    views.hidden = note.hidden = false;
    note.inert = true;
    for (const button of buttons) {
      button.addEventListener('click', () => {
        const presenter = button.dataset.perspective === 'speaker';
        for (const item of buttons) item.setAttribute('aria-pressed', String(button === item));
        note.inert = !presenter;
        stage.classList.toggle('show-notes', presenter);
      });
    }
    // Store the position as a fraction of usable space so rotating a phone
    // cannot strand the notes off the illustration or over the view switch.
    let x = .21, y = .65, drag, moved = false;
    function place(left, top, animate = false) {
      const width = Math.max(1, stage.clientWidth - note.offsetWidth - 24);
      const height = Math.max(1, views.offsetTop - note.offsetHeight - 24);
      x = left == null ? x : Math.max(0, Math.min(1, (left - 12) / width));
      y = top == null ? y : Math.max(0, Math.min(1, (top - 12) / height));
      const dx = note.offsetLeft - (12 + x * width);
      const dy = note.offsetTop - (12 + y * height);
      note.style.left = 12 + x * width + 'px';
      note.style.top = 12 + y * height + 'px';
      if (animate && !reduced.matches) {
        note.animate([{translate: dx + 'px ' + dy + 'px'}, {translate:'0 0'}],
          {duration: 380, easing: 'cubic-bezier(.22,1,.36,1)'});
      }
    }
    const resize = new ResizeObserver(() => place());
    resize.observe(stage);
    resize.observe(note);
    note.addEventListener('pointerdown', e => {
      if (!e.isPrimary || e.button !== 0) return;
      moved = false;
      drag = {id:e.pointerId, x:e.clientX, y:e.clientY, left:note.offsetLeft, top:note.offsetTop};
      note.setPointerCapture(e.pointerId);
    });
    note.addEventListener('pointermove', e => {
      if (drag?.id !== e.pointerId) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      place(drag.left + dx, drag.top + dy);
    });
    note.addEventListener('lostpointercapture', () => { drag = null; });
    note.addEventListener('click', e => {
      if (moved && e.detail) return;
      y = y > .5 ? .11 : .88;
      place(null, null, true);
    });
    note.addEventListener('keydown', e => {
      const step = {ArrowLeft:[-18,0], ArrowRight:[18,0], ArrowUp:[0,-18], ArrowDown:[0,18]}[e.key];
      if (!step) return;
      e.preventDefault();
      place(note.offsetLeft + step[0], note.offsetTop + step[1]);
    });
  }
  preparePreview(document.querySelector('.preview-stage'));

  if (!window.gsap || !window.ScrollTrigger) return;
  gsap.registerPlugin(ScrollTrigger);
  const mm = gsap.matchMedia();
  mm.add('(prefers-reduced-motion: no-preference)', () => {
    gsap.from(frame, {opacity: 0, duration: .75, ease: 'power2.out', clearProps: 'opacity'});
  });
  document.fonts.ready.then(() => ScrollTrigger.refresh());
})();
