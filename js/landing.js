// Older links and installed shortcuts opened the Camvis workspace at the root URL.
const routes = new Set([
  'monitor', 'workspace', 'room', 'history', 'jadwal', 'pic-data', 'pic-detail',
  'absensi', 'accounts', 'account-detail', 'account-logs', 'my-profile', 'my-attendance'
]);
const route = location.hash.slice(1).replace(/^\//, '').split('/')[0].toLowerCase();
const params = new URLSearchParams(location.search);
const installedApp = window.matchMedia('(display-mode: standalone)').matches ||
  window.navigator.standalone === true ||
  /^android-app:\/\/(?:app\.vercel\.camvis_apps\.twa|io\.github\.joikkk\.twa)(?:\/|$)/.test(document.referrer);

if (params.get('login') === '1') {
  location.replace('./workspace.html#workspace');
} else if (routes.has(route) || ['page', 'view', 'tab', 'route'].some(key => params.has(key))) {
  location.replace('./workspace.html' + location.search + location.hash);
} else if (installedApp && params.get('home') !== '1' && !location.hash) {
  location.replace('./workspace.html');
}

function setupSchoolCarousel() {
  const list = document.getElementById('school-list');
  const controls = document.querySelector('.carousel-controls');
  if (!list || !controls) return;

  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const toggle = controls.querySelector('[data-carousel-action="toggle"]');
  let autoplay = !motion.matches;
  let inView = !('IntersectionObserver' in window);
  let pointerOver = false;
  let timer;

  function move(direction) {
    const edge = list.scrollWidth - list.clientWidth;
    if (edge <= 0) return;
    const step = list.children[1].offsetLeft - list.children[0].offsetLeft;
    const target = direction > 0 && list.scrollLeft >= edge - 2 ? 0
      : direction < 0 && list.scrollLeft <= 2 ? edge
      : list.scrollLeft + direction * step;
    list.scrollTo({ left: Math.min(edge, Math.max(0, target)), behavior: motion.matches ? 'instant' : 'smooth' });
  }

  function refresh() {
    clearInterval(timer);
    controls.hidden = list.scrollWidth <= list.clientWidth + 2;
    toggle.textContent = autoplay ? 'Jeda' : 'Putar';
    if (!controls.hidden && autoplay && inView && !document.hidden) {
      timer = setInterval(() => {
        const focus = document.activeElement;
        if (!pointerOver && !controls.contains(focus) && !list.contains(focus)) move(1);
      }, 4600);
    }
  }

  controls.addEventListener('click', event => {
    const action = event.target.closest('[data-carousel-action]')?.dataset.carouselAction;
    if (action === 'toggle') autoplay = !autoplay;
    if (action === 'previous') move(-1);
    if (action === 'next') move(1);
    refresh();
  });
  list.addEventListener('pointerenter', () => { pointerOver = true; });
  list.addEventListener('pointerleave', () => { pointerOver = false; });
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('resize', refresh);
  motion.addEventListener('change', () => {
    if (motion.matches) autoplay = false;
    refresh();
  });
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      refresh();
    }, { threshold: 0.25 }).observe(list);
  }
  refresh();
}

setupSchoolCarousel();
