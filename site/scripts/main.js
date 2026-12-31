(() => {
  const root = document.documentElement;
  const en = root.lang === 'en';
  const menu = document.getElementById('menu');
  const burger = document.querySelector('.menu-toggle');
  const narrow = matchMedia('(max-width: 1023px)');
  const groups = document.querySelectorAll('.nav-group');
  const modal = document.querySelector('.install');
  const theme = document.querySelector('[data-theme-toggle]');
  root.classList.add('js');

  function setGroup(group, open) {
    group.classList.toggle('open', open);
    const button = group.querySelector('button');
    if (button && !narrow.matches) button.setAttribute('aria-expanded', String(open));
  }

  function closeGroups(except) {
    for (const group of groups) if (group !== except) setGroup(group, false);
  }

  function setMenu(open, restore = false) {
    if (!menu) return;
    closeGroups();
    root.classList.toggle('menu-open', open);
    burger.setAttribute('aria-expanded', String(open));
    burger.setAttribute('aria-label', open ? (en ? 'Close menu' : '关闭菜单') : (en ? 'Open menu' : '打开菜单'));
    menu.inert = narrow.matches && !open;
    if (open) menu.scrollTop = 0;
    document.querySelector('main').inert = open;
    document.querySelector('footer').inert = open;
    if (restore) burger.focus({ preventScroll: true });
  }

  if (menu) {
    // On touch layouts the nested links are always visible in the menu.
    const language = menu.querySelector('.language-switch');
    const download = menu.querySelector(':scope > .pill');
    const adapt = () => {
      setMenu(false);
      // One switch, also reachable when the mobile drawer is closed.
      (narrow.matches ? burger : download).before(language);
      const trigger = menu.querySelector('.nav-group > button');
      trigger.disabled = narrow.matches;
      if (narrow.matches) trigger.removeAttribute('aria-expanded');
    };
    adapt();
    narrow.addEventListener('change', adapt);
    language.addEventListener('click', () => {
      if (narrow.matches) setMenu(false);
    });
    burger.addEventListener('click', () => setMenu(!root.classList.contains('menu-open')));
    menu.addEventListener('click', e => {
      if (e.target.closest('a') && !e.target.closest('[data-install]')) setMenu(false);
    });
    for (const group of groups) {
      const primary = group.firstElementChild;
      let openedOnHover = false;
      group.addEventListener('pointerenter', event => {
        if (narrow.matches || event.pointerType !== 'mouse') return;
        closeGroups(group);
        openedOnHover = !group.classList.contains('open');
        setGroup(group, true);
      });
      group.addEventListener('pointerleave', () => {
        if (!narrow.matches && !group.querySelector(':focus-visible')) setGroup(group, false);
      });
      group.addEventListener('focusout', e => {
        if (!group.contains(e.relatedTarget) && !narrow.matches) setGroup(group, false);
      });
      primary.addEventListener('keydown', e => {
        if (narrow.matches || e.key !== 'ArrowDown') return;
        e.preventDefault();
        setGroup(group, true);
        group.querySelector('.dropdown a').focus();
      });
      if (primary.tagName === 'BUTTON') {
        primary.addEventListener('click', () => {
          if (!narrow.matches) {
            closeGroups(group);
            setGroup(group, openedOnHover || !group.classList.contains('open'));
            openedOnHover = false;
          }
        });
      } else {
        primary.addEventListener('focus', () => {
          if (primary.matches(':focus-visible') && !narrow.matches) setGroup(group, true);
        });
      }
    }
    document.addEventListener('pointerdown', e => {
      if (!e.target.closest('.nav-group')) closeGroups();
    });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      if (root.classList.contains('menu-open')) {
        setMenu(false, true);
      } else {
        const active = document.querySelector('.nav-group.open');
        if (active?.contains(document.activeElement)) active.firstElementChild.focus();
        closeGroups();
      }
    });
  }

  theme?.setAttribute('aria-pressed', String(root.dataset.theme === 'dark'));
  function switchTheme() {
    const dark = root.dataset.theme !== 'dark';
    root.dataset.theme = dark ? 'dark' : 'light';
    theme.setAttribute('aria-pressed', String(dark));
    try { localStorage.setItem('auro-site-theme', root.dataset.theme); } catch {}
  }
  theme?.addEventListener('click', () => {
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      switchTheme();
      return;
    }
    const rect = theme.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    const center = ' at ' + x + 'px ' + y + 'px)';
    const change = document.startViewTransition(switchTheme);
    change.ready.then(() => {
      root.animate({clipPath: ['circle(12px' + center, 'circle(' + radius + 'px' + center]},
        {duration: 570, easing:'cubic-bezier(.4,0,.15,1)', pseudoElement:'::view-transition-new(root)'});
    }).catch(() => { /* A second switch or navigation can skip the transition. */ });
  });

  function dismissOnBackdrop(dialog) {
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right ||
          event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
    });
  }

  if (modal?.showModal) {
    const status = modal.querySelector('[role=status]');
    const openInstaller = source => {
      status.textContent = '';
      setMenu(false, root.classList.contains('menu-open'));
      modal.querySelector('details').open = source;
      modal.showModal();
    };
    document.querySelectorAll('[data-install]').forEach(link => {
      link.addEventListener('click', e => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        openInstaller(link.dataset.install === 'source');
      });
    });
    if (location.hash === '#quick-start') openInstaller(false);
    dismissOnBackdrop(modal);
    modal.querySelector('[data-copy]').addEventListener('click', async () => {
      const code = modal.querySelector('code');
      try {
        await navigator.clipboard.writeText(code.textContent);
        status.textContent = en ? 'Copied' : '已复制';
      } catch {
        getSelection()?.selectAllChildren(code);
        status.textContent = en ? 'Select and copy manually' : '请手动复制';
      }
    });
  }

  const previews = document.querySelectorAll('[data-zoom-src]');
  if (previews.length) {
    const box = document.createElement('dialog');
    box.className = 'lightbox';
    box.setAttribute('aria-label', en ? 'Screenshot preview' : '截图预览');
    box.innerHTML = '<form method="dialog"><span></span><button><svg class="icon" width="20" height="20" aria-hidden="true"><use href="#close"/></svg></button></form><img alt="">';
    box.querySelector('button').setAttribute('aria-label', en ? 'Close' : '关闭');
    document.body.appendChild(box);
    dismissOnBackdrop(box);
    previews.forEach(el => {
      const open = () => {
        const shot = el.querySelector('.sample');
        const src = shot && Number(getComputedStyle(shot).opacity) > .5 ? shot.src : el.dataset.zoomSrc;
        const alt = el.alt || el.querySelector('img').alt;
        box.querySelector('img').src = src;
        box.querySelector('img').alt = alt;
        box.querySelector('span').textContent = alt;
        box.showModal();
      };
      if (el.tagName === 'IMG') {
        el.setAttribute('tabindex', '0');
        el.setAttribute('role', 'button');
        el.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            open();
          }
        });
      }
      el.addEventListener('click', open);
    });
  }
})();
