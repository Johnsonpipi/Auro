(() => {
  const control = document.querySelector('[aria-controls="privacy-questions"]');
  const questions = [...document.querySelectorAll('#privacy-questions details')];
  const expand = control.textContent;

  function sync() {
    const allOpen = questions.every(item => item.open);
    control.textContent = allOpen ? control.dataset.collapse : expand;
    control.setAttribute('aria-expanded', String(allOpen));
  }

  control.addEventListener('click', () => {
    const open = questions.some(item => !item.open);
    for (const item of questions) item.open = open;
    sync();
  });
  for (const item of questions) item.addEventListener('toggle', sync);
  sync();
  control.hidden = false;
})();
