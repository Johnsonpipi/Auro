// Keep anchors and scroll geometry still. Only the contents of each scene move.
(() => {
  if (!Element.prototype.animate || !window.IntersectionObserver) return;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const stacked = matchMedia('(max-width: 720px)');
  const scenes = new Map();
  const playing = new Map();
  const ease = 'cubic-bezier(.22,1,.36,1)';

  function animate(node, frames, duration, delay = 0) {
    if (!node) return;
    playing.get(node)?.cancel();
    const animation = node.animate(frames, {duration, delay, easing: ease, fill: 'backwards'});
    playing.set(node, animation);
    animation.onfinish = () => {
      if (playing.get(node) === animation) playing.delete(node);
    };
  }
  function lift(node, direction, delay = 0, distance = 28, opacity = 0) {
    animate(node, [
      {opacity, translate: '0 ' + distance * direction + 'px'},
      {opacity: 1, translate: '0 0'}
    ], 640, delay);
  }
  function sequence(nodes, direction, step, start = 0) {
    const ordered = [...nodes];
    if (direction < 0) ordered.reverse();
    ordered.forEach((node, i) => lift(node, direction, start + step * i));
  }
  function scene(selector, play) {
    document.querySelectorAll(selector).forEach(node => scenes.set(node, play));
  }

  scene('.intro, .page-hero-inner', (node, direction) => sequence(node.children, direction, 85));
  scene('.showcase', (node, direction) => {
    sequence(node.querySelectorAll('.feature-heading, .selected .details p, :scope > .pill'), direction, 52);
    animate(node.querySelector('.selected .demo'), [
      {scale: .955, clipPath: 'inset(0 0 0 100% round 14px)'},
      {scale: 1, clipPath: 'inset(0 0 0 0 round 14px)'}
    ], 790);
  });

  // The two illustrated panels unfold from their inner edges like adjoining pages.
  scene('.preview-stage, .spread-art', (node, direction) => {
    const left = node.matches('.preview-stage, .privacy .spread-art');
    const inset = left === (direction > 0) ? '0 0 0 100%' : '0 100% 0 0';
    animate(node, [
      {clipPath: 'inset(' + inset + ' round 14px)'},
      {clipPath: 'inset(0 0 0 0 round 14px)'}
    ], 770);
    animate(node.querySelector('img'), [{transform: 'scale(1.12)'}, {transform: 'scale(1)'}], 1050);
  });
  scene('.present > div', (node, direction) => sequence(node.children, direction, 90, 55));
  scene('.spread-copy', (node, direction) => {
    sequence(node.querySelectorAll(':scope > :is(h1,h2,.privacy-heading,.privacy-intro,.pill), .choices details'),
      direction, 50, 30);
  });

  scene('.guides h2', lift);
  scene('.resource', (node, direction) => {
    const cards = [...node.parentElement.children];
    const index = (direction < 0 ? cards.reverse() : cards).indexOf(node);
    animate(node, [
      {opacity: 0, transform: 'perspective(1000px) translateY(' + 44 * direction + 'px) rotateX(' + -9 * direction + 'deg)'},
      {opacity: 1, transform: 'perspective(1000px) translateY(0px) rotateX(0deg)'}
    ], 740, stacked.matches ? 0 : 100 * index);
  });
  scene('.finale', (node, direction) => {
    animate(node.querySelector('img'), [{scale: 1.12, opacity: .45}, {scale: 1, opacity: 1}], 1280);
    sequence(node.querySelectorAll('h2, .pill, nav'), direction, 100, 70);
  });
  scene('.article-stack > *', (node, direction) => lift(node, direction, 0, 16));

  // Remember which edge each scene left through. A fast scroll can move
  // a whole row into the middle of the screen between observer callbacks.
  const edge = new Map();
  const observer = new IntersectionObserver(entries => {
    for (const {target, isIntersecting, boundingClientRect} of entries) {
      if (!isIntersecting) {
        edge.set(target, boundingClientRect.top < 0 ? -1 : 1);
        continue;
      }
      const direction = edge.get(target) || 1;
      edge.set(target, 0);
      if (reduced.matches || playing.has(target) || target.contains(document.activeElement)) continue;
      scenes.get(target)(target, direction);
    }
  }, {rootMargin: '-66px 0px -4px'});

  // A partly visible destination has already played its entrance. Bring the
  // illustration into focus on a navigation click without hiding its contents.
  document.addEventListener('click', event => {
    if (reduced.matches || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest('a[href^="#"]');
    const destination = link?.hash && document.getElementById(link.hash.slice(1));
    if (!destination || !destination.matches('main > section')) return;
    const direction = destination.getBoundingClientRect().top < 72 ? -1 : 1;
    for (const [node, side] of edge) {
      if (side || !destination.contains(node) || playing.has(node)) continue;
      const art = node.querySelector(':scope > img, .selected .demo');
      const title = node.matches('h2') ? node : node.querySelector('h2');
      if (art && !playing.has(art)) {
        const zoom = art.matches('.demo') ? .965 : 1.065;
        // Interpolate to and from the current zoom, including presenter mode.
        animate(art, [{scale: zoom, offset: .65}], 880);
      }
      if (title && !playing.has(title)) lift(title, direction, 0, 12, .6);
    }
  });
  function sync() {
    observer.disconnect();
    edge.clear();
    for (const animation of playing.values()) animation.cancel();
    playing.clear();
    if (!reduced.matches) for (const node of scenes.keys()) observer.observe(node);
  }
  reduced.addEventListener('change', sync);
  sync();
})();
