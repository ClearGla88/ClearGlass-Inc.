(() => {
  "use strict";
  const theme = document.querySelector(".mc-theme-toggle");
  if (theme) {
    theme.addEventListener("click", () => {
      const light = document.body.classList.toggle("mc-light");
      theme.setAttribute("aria-pressed", String(light));
    });
    theme.setAttribute("aria-label", "Light technical theme");
    theme.hidden = false;
  }
  const form = document.getElementById("mission-filters");
  const search = document.getElementById("mission-search");
  const category = document.getElementById("classification-filter");
  const count = document.getElementById("mission-results-count");
  const empty = document.getElementById("mission-empty");
  const cards = [...document.querySelectorAll("#mission-grid [data-category]")];
  if (!form || !search || !category || !count || !empty || !cards.length) return;
  for (const name of new Set(cards.map(card => card.dataset.category))) {
    category.add(new Option(name, name));
  }
  function filter() {
    const query = search.value.trim().toLowerCase();
    let matches = 0;
    for (const card of cards) {
      const group = card.dataset.category;
      card.hidden = (category.value !== "all" && category.value !== group)
        || !(card.textContent + " " + group).toLowerCase().includes(query);
      if (!card.hidden) matches++;
    }
    count.textContent = matches + (matches === 1 ? " project" : " projects");
    empty.hidden = matches !== 0;
  }
  form.addEventListener("input", filter);
  form.addEventListener("change", filter);
  // "reset" fires before the fields clear. After a click, microtasks run as soon
  // as this listener returns, so wait a task to read the cleared values.
  form.addEventListener("reset", () => setTimeout(filter));
  form.addEventListener("submit", event => event.preventDefault());
  filter();
  form.hidden = false;
})();
