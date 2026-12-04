// Older links and installed shortcuts opened the Camvis workspace at the root URL.
const routes = new Set([
  'monitor', 'workspace', 'room', 'history', 'jadwal', 'pic-data', 'pic-detail',
  'absensi', 'accounts', 'account-detail', 'account-logs', 'my-profile', 'my-attendance'
]);
const route = location.hash.slice(1).replace(/^\//, '').split('/')[0].toLowerCase();
const params = new URLSearchParams(location.search);

if (params.get('login') === '1') {
  location.replace('./workspace.html#workspace');
} else if (routes.has(route) || ['page', 'view', 'tab', 'route'].some(key => params.has(key))) {
  location.replace('./workspace.html' + location.search + location.hash);
}
