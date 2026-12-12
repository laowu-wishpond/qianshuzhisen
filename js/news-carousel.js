/* 首頁「營區最新消息」左右滑動的公告欄（2026-12-09）
   手機用手指左右滑；電腦可以按左右箭頭或下面的小圓點。純原生捲動＋scroll-snap，這支只負責箭頭、圓點和「第幾則」。 */
(function () {
  var slider = document.getElementById("newsSlider");
  if (!slider) return;
  var track = slider.querySelector(".news-track");
  var slides = Array.prototype.slice.call(slider.querySelectorAll(".news-slide"));
  var prev = slider.querySelector(".news-nav.prev");
  var next = slider.querySelector(".news-nav.next");
  var dotsBox = slider.querySelector(".news-dots");
  var count = slider.querySelector(".news-count");
  if (!track || !slides.length) return;

  function step() {
    return slides.length > 1 ? slides[1].offsetLeft - slides[0].offsetLeft : track.clientWidth;
  }
  function maxScroll() { return Math.max(0, track.scrollWidth - track.clientWidth); }
  function perView() { return Math.max(1, Math.round(track.clientWidth / step())); }
  function firstIndex() {
    if (track.scrollLeft >= maxScroll() - 2) return Math.max(0, slides.length - perView());
    return Math.max(0, Math.min(slides.length - 1, Math.round(track.scrollLeft / step())));
  }
  function go(i) {
    i = Math.max(0, Math.min(slides.length - 1, i));
    var left = Math.min(slides[i].offsetLeft - slides[0].offsetLeft, maxScroll());
    try { track.scrollTo({ left: left, behavior: "smooth" }); } catch (e) { track.scrollLeft = left; }
  }

  var dots = slides.map(function (_, i) {
    var b = document.createElement("button");
    b.type = "button";
    b.className = "news-dot";
    b.setAttribute("aria-label", "第 " + (i + 1) + " 則 / Item " + (i + 1));
    b.addEventListener("click", function () { go(i); });
    if (dotsBox) dotsBox.appendChild(b);
    return b;
  });

  function update() {
    var first = firstIndex();
    var n = perView();
    var last = Math.min(slides.length - 1, first + n - 1);
    dots.forEach(function (d, i) { d.classList.toggle("on", i >= first && i <= last); });
    if (count) count.textContent = (n > 1 ? (first + 1) + "–" + (last + 1) : String(first + 1)) + " / " + slides.length;
    if (prev) prev.disabled = track.scrollLeft <= 2;
    if (next) next.disabled = track.scrollLeft >= maxScroll() - 2;
    // 影片滑出畫面就暫停，免得看不到還在出聲
    slides.forEach(function (s, i) {
      if (i >= first && i <= last) return;
      var v = s.querySelector("video");
      if (v && !v.paused) { try { v.pause(); } catch (e) {} }
    });
  }

  if (prev) prev.addEventListener("click", function () { go(firstIndex() - perView()); });
  if (next) next.addEventListener("click", function () { go(firstIndex() + perView()); });

  var ticking = false;
  track.addEventListener("scroll", function () {
    if (ticking) return;
    ticking = true;
    (window.requestAnimationFrame || setTimeout)(function () { ticking = false; update(); });
  }, { passive: true });
  window.addEventListener("resize", update);
  window.addEventListener("load", update);
  update();
})();
