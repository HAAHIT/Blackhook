import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { CustomEase } from 'gsap/CustomEase';
import Lenis from 'lenis';

gsap.registerPlugin(ScrollTrigger, CustomEase);

/* miralabs.ai's motion language, in our dark+gold film:
   it leans on two signature cubic-béziers plus framer-motion springs.
   We recreate the curves verbatim with CustomEase and approximate the
   spring's overshoot with GSAP's back.out. Used everywhere below so the
   whole page shares one cohesive, premium cadence.
     · cine — long soft decelerate for reveals      (.25,.1,.35,1)
     · snap — punchy in/out for transforms          (.4,0,.1,1)
     · spring — the framer overshoot (stiff~300)      back.out(1.6) */
CustomEase.create('pf-cine', '0.25,0.1,0.35,1');
CustomEase.create('pf-snap', '0.4,0,0.1,1');
const EASE_CINE = 'pf-cine';
const EASE_SPRING = 'back.out(1.6)';

/* Reveal bookkeeping. Each registered element gets a guarded play() so it
   reveals at most once, whether fired by its ScrollTrigger or force-kicked
   at load. The kick is what saves content that's already scrolled past on
   load (anchor deep-link, browser scroll restoration) — with `once:true`,
   ScrollTrigger won't fire onEnter for elements above the start line, so
   they'd otherwise stay invisible and blurred forever. */
let reveals: { el: HTMLElement; play: () => void }[] = [];
let revealed: WeakSet<HTMLElement> = new WeakSet();
const START_RATIO = 0.88; // mirrors the 'top 88%' trigger start

function makeReveal(el: HTMLElement, run: () => void) {
  const play = () => { if (revealed.has(el)) return; revealed.add(el); run(); };
  reveals.push({ el, play });
  return play;
}

// Force-reveal anything already at or above the trigger start at load, so
// deep-linked / restored scroll positions never strand hidden content.
function kickPassedReveals() {
  const startLine = window.innerHeight * START_RATIO;
  reveals.forEach(({ el, play }) => {
    if (el.getBoundingClientRect().top < startLine) play();
  });
}

/* The mira reveal "fingerprint": rise + 3D flip + scale + blur clearing
   to sharp. Tunable per call so cards flip harder than paragraphs. */
type LiftOpts = {
  y?: number; rotateX?: number; scale?: number; blur?: number;
  duration?: number; ease?: string; stagger?: number;
  start?: string; perspective?: number;
};
function revealLift(els: HTMLElement[] | HTMLElement | null, opts: LiftOpts = {}) {
  const list = !els ? [] : Array.isArray(els) ? els : [els];
  if (!list.length) return;
  const {
    y = 26, rotateX = 0, scale = 1, blur = 8,
    duration = 1.0, ease = EASE_CINE, stagger = 0,
    start = 'top 88%', perspective = 1100,
  } = opts;
  gsap.set(list, {
    opacity: 0, y, rotateX, scale,
    filter: `blur(${blur}px)`,
    transformPerspective: perspective, transformOrigin: '50% 100%',
  });
  const to = { opacity: 1, y: 0, rotateX: 0, scale: 1, filter: 'blur(0px)', duration, ease };
  list.forEach((el) => makeReveal(el, () => gsap.to(el, { ...to })));
  ScrollTrigger.batch(list, {
    start,
    onEnter: (batch) => {
      // Animate the group together (keeps the stagger); skip any element a
      // kick already revealed, and mark the rest so a later kick won't repeat.
      const fresh = (batch as HTMLElement[]).filter((el) => !revealed.has(el));
      fresh.forEach((el) => revealed.add(el));
      if (fresh.length) gsap.to(fresh, { ...to, stagger, overwrite: true });
    },
    once: true,
  });
}

let lenis: Lenis | null = null;
let lenisRaf: number | null = null;
let backdrop: { destroy: () => void } | null = null;
let pageSphere: { setMorphState: (n: number) => void; setProgress: (n: number) => void; destroy: () => void } | null = null;
const isTouch = () => window.matchMedia('(pointer: coarse)').matches;
const prefersReduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/* Lifecycle. React StrictMode runs init → destroy → init in development, and
   any real unmount must leave nothing behind, so every init owns:
     · a generation number — async work (lazy three.js imports, the loader's
       readiness wait) checks it and bails if a destroy happened meanwhile;
     · a gsap.context — every tween, set, ScrollTrigger and matchMedia made
       inside it is reverted on destroy, so a second init starts from the
       markup's own styles rather than half-finished inline ones;
     · an AbortController — every DOM listener passes `on()` as its options,
       so destroy removes them all in one call;
     · a list of one-off cleanups for anything else (rAF loops, inert, nodes
       we inserted). */
let gen = 0;
let ctx: gsap.Context | null = null;
let ac = new AbortController();
let cleanups: Array<() => void> = [];
const on = (opts: AddEventListenerOptions = {}): AddEventListenerOptions => ({ ...opts, signal: ac.signal });
// Run fn inside the live context (recorded for revert), unless the init that
// scheduled it has since been destroyed.
const inContext = (owner: number, fn: () => void) => {
  if (owner !== gen || !ctx) return;
  ctx.add(fn);
};

/* The loader and intro are React-rendered, so hide them rather than removing
   nodes React still owns (a removed node makes React's own unmount throw). */
function retire(el: HTMLElement) {
  el.hidden = true;
  el.style.display = 'none';
}

/* A deep link (/hitesh#contact) names the section the visitor came for: skip
   the intent picker and land them on it. getElementById, not querySelector,
   so an arbitrary hash can't throw as an invalid selector. */
function hashTarget(): HTMLElement | null {
  let id = window.location.hash.slice(1);
  if (!id) return null;
  try { id = decodeURIComponent(id); } catch { /* keep the raw hash */ }
  return document.getElementById(id);
}

function jumpTo(el: HTMLElement) {
  const y = el.getBoundingClientRect().top + window.scrollY;
  if (lenis) lenis.scrollTo(y, { immediate: true, force: true });
  // 'instant' overrides the stylesheet's scroll-behavior: smooth.
  else window.scrollTo({ top: y, behavior: 'instant' });
}

/* The intent picker is a one-off: once dismissed it stays dismissed on later
   visits. Storage can be unavailable (privacy modes), so failures just mean
   the picker shows again. */
const INTRO_KEY = 'pf-intro-seen';
function introSeen(): boolean {
  try { return window.localStorage.getItem(INTRO_KEY) === '1'; } catch { return false; }
}
function markIntroSeen() {
  try { window.localStorage.setItem(INTRO_KEY, '1'); } catch { /* not persisted */ }
}

/* Probe for a usable WebGL context once, before constructing any three.js
   renderer. Without this, three.js logs a barrage of context-creation errors
   to the console on machines/browsers where WebGL is unavailable or disabled,
   even though we already fall back to the CSS layers. */
let webglOk: boolean | null = null;
const hasWebGL = () => {
  if (webglOk !== null) return webglOk;
  try {
    const canvas = document.createElement('canvas');
    webglOk = !!(canvas.getContext('webgl2') || canvas.getContext('webgl'));
  } catch {
    webglOk = false;
  }
  return webglOk;
};

function setupLenis() {
  lenis = new Lenis({
    duration: 1.2,
    easing: (t) => Math.min(1, 1.001 - Math.pow(2, -10 * t)),
    smoothWheel: true,
  });
  lenis.on('scroll', () => ScrollTrigger.update());
  const tick = (t: number) => { lenis!.raf(t); lenisRaf = requestAnimationFrame(tick); };
  lenisRaf = requestAnimationFrame(tick);
}

function splitWords(el: HTMLElement): HTMLElement[] {
  if (!el) return [];
  // Already split by an earlier init: hand back the same word spans, so a
  // re-init re-arms and reveals them instead of leaving them hidden.
  if (el.dataset['split'] === '1') return Array.from(el.querySelectorAll<HTMLElement>('.pf-word-i'));
  el.dataset['split'] = '1';
  const tmp = document.createElement('div');
  tmp.innerHTML = el.innerHTML;
  const words: HTMLElement[] = [];
  function walk(node: Node, parent: HTMLElement) {
    node.childNodes.forEach((child) => {
      if (child.nodeType === 3) {
        child.textContent!.split(/(\s+)/).forEach((p) => {
          if (!p) return;
          if (/^\s+$/.test(p)) { parent.appendChild(document.createTextNode(' ')); }
          else {
            const w = document.createElement('span'); w.className = 'pf-word';
            const i = document.createElement('span'); i.className = 'pf-word-i';
            i.textContent = p; w.appendChild(i); parent.appendChild(w); words.push(i);
          }
        });
      } else if (child.nodeType === 1) {
        const c = (child as Element).cloneNode(false) as HTMLElement;
        parent.appendChild(c); walk(child, c);
      }
    });
  }
  el.innerHTML = ''; walk(tmp, el);
  return words;
}

function setupCursor() {
  if (isTouch()) return;
  const el = document.querySelector<HTMLElement>('.pf-cursor');
  if (!el) return;
  const ring = el.querySelector<HTMLElement>('.pf-cursor-ring');
  const dot = el.querySelector<HTMLElement>('.pf-cursor-dot');
  const label = el.querySelector<HTMLElement>('.pf-cursor-label');
  let tx = 0, ty = 0, rx = 0, ry = 0, first = true;

  window.addEventListener('pointermove', (e) => {
    if (first) { el.classList.add('on'); rx = e.clientX; ry = e.clientY; first = false; }
    tx = e.clientX; ty = e.clientY;
    if (dot) gsap.to(dot, { x: tx, y: ty, duration: 0.1, ease: 'power3.out', overwrite: 'auto' });
  }, on());
  window.addEventListener('pointerleave', () => el.classList.add('hide'), on());
  window.addEventListener('pointerenter', () => el.classList.remove('hide'), on());
  window.addEventListener('pointerdown', () => el.classList.add('press'), on());
  window.addEventListener('pointerup', () => el.classList.remove('press'), on());

  // The ring trails the cursor; in label/disc modes it settles faster so
  // the text feels "attached" rather than lagging behind.
  let raf = 0;
  const tick = () => {
    const ease = el.classList.contains('label') ? 0.22 : 0.14;
    rx += (tx - rx) * ease; ry += (ty - ry) * ease;
    if (ring) ring.style.transform = `translate3d(${rx}px,${ry}px,0) translate(-50%,-50%)`;
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);
  cleanups.push(() => {
    cancelAnimationFrame(raf);
    el.classList.remove('on', 'hide', 'press', 'link', 'label');
  });

  // Morph the cursor by intent: labelled disc over [data-cursor] elements,
  // a slim gold ring over any other interactive target.
  document.addEventListener('pointerover', (e) => {
    const target = e.target as Element;
    const labeled = target.closest?.('[data-cursor]') as HTMLElement | null;
    if (labeled) {
      if (label) label.textContent = labeled.dataset['cursor'] ?? '';
      el.classList.add('label');
      el.classList.remove('link');
    } else if (target.closest?.('a, button')) {
      el.classList.add('link');
      el.classList.remove('label');
    } else {
      el.classList.remove('link', 'label');
    }
  }, on());
}

/* Gold spotlight that tracks the pointer across each work panel
   (drawn by .pf-wpanel::before from --mx/--my). */
function setupSpotlight() {
  if (isTouch()) return;
  document.querySelectorAll<HTMLElement>('.pf-wpanel').forEach((card) => {
    card.addEventListener('pointermove', (e) => {
      const r = card.getBoundingClientRect();
      card.style.setProperty('--mx', `${((e.clientX - r.left) / r.width) * 100}%`);
      card.style.setProperty('--my', `${((e.clientY - r.top) / r.height) * 100}%`);
    }, on());
  });
}

function setupMagnetic() {
  if (isTouch() || prefersReduced()) return;
  document.querySelectorAll<HTMLElement>('.pf-magnetic').forEach((el) => {
    let rect: DOMRect | null = null;
    el.addEventListener('pointerenter', () => { rect = el.getBoundingClientRect(); }, on());
    el.addEventListener('pointermove', (e) => {
      if (!rect) rect = el.getBoundingClientRect();
      gsap.to(el, {
        x: (e.clientX - (rect.left + rect.width / 2)) * 0.3,
        y: (e.clientY - (rect.top + rect.height / 2)) * 0.3,
        duration: 0.5, ease: 'power3.out',
      });
    }, on());
    el.addEventListener('pointerleave', () => {
      rect = null;
      gsap.to(el, { x: 0, y: 0, duration: 0.8, ease: 'elastic.out(1,0.5)' });
    }, on());
  });
}

/* WebGL hero backdrop — desktop, motion-on, sized-up screens only.
   Everything else keeps the CSS aurora fallback (see .pf-webgl::before). */
function setupWebGL() {
  const el = document.querySelector<HTMLElement>('.pf-webgl');
  if (!el) return;
  if (isTouch() || prefersReduced() || window.innerWidth < 760 || !hasWebGL()) return;
  const owner = gen;
  // Lazy-load three.js only on capable desktops, after first paint.
  import('./portfolio-webgl').then(({ Backdrop }) => {
    // A destroy (or StrictMode's dev remount) can land before the chunk
    // does; mounting then would leave an orphaned canvas and render loop.
    if (owner !== gen) return;
    try {
      Backdrop.mount(el);
    } catch {
      return;
    }
    backdrop = Backdrop;
    requestAnimationFrame(() => { if (owner === gen) el.classList.add('on'); });
    cleanups.push(() => el.classList.remove('on'));
    inContext(owner, () => {
      ScrollTrigger.create({
        trigger: '.pf-hero', start: 'top top', end: 'bottom top',
        onUpdate: (self) => Backdrop.setScroll(self.progress),
      });
    });
  }).catch(() => { /* WebGL unavailable — CSS aurora fallback stays */ });
}

function setupProgress() {
  const bar = document.querySelector<HTMLElement>('.pf-progress span');
  if (!bar) return;
  ScrollTrigger.create({
    start: 0, end: 'max',
    onUpdate: (self) => { bar.style.transform = `scaleX(${self.progress})`; },
  });
}

/* Intro preloader — holds the page while the webfonts load (so the first
   layout the visitor sees, and every pin measured from it, is the final one),
   then counts out to 100, curtains up and hands off. It waits for real
   readiness rather than a fixed timer: a cached visit clears in about a
   second, and a slow network is capped so the page is never held hostage.
   On reduced motion it's skipped instantly. */
const LOADER_MIN_MS = 500;
const LOADER_MAX_MS = 2500;
const wait = (ms: number) => new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });

// Resolves once the webfonts have loaded — the only thing that moves this
// layout (the one image has fixed dimensions). The Google Fonts stylesheet
// loads async (media="print", swapped to "all" by its onload), so wait for
// that first, then force a style pass so its faces start loading before
// asking document.fonts whether loading is done. Deliberately not tied to
// window 'load', which would also wait on the async analytics script.
// The link's onerror marks data-pf-fonts="error" (see hitesh.html), so a
// sheet that already failed before we got here counts as settled instead of
// waiting on an error event that has come and gone.
function fontsReady(): Promise<void> {
  const link = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href*="fonts.googleapis.com"]');
  const settled = !link
    || link.dataset['pfFonts'] === 'error'
    || (link.sheet !== null && link.media !== 'print');
  const sheet = settled
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        link.addEventListener('load', () => resolve(), on({ once: true }));
        link.addEventListener('error', () => resolve(), on({ once: true }));
      });
  return sheet
    .then(() => {
      void document.body.offsetHeight; // style pass: kicks off the font loads
      return document.fonts?.ready;
    })
    .then(() => undefined);
}

function setupPreloader(done: () => void) {
  const loader = document.querySelector<HTMLElement>('.pf-loader');
  if (!loader || loader.hidden || prefersReduced()) {
    if (loader) retire(loader);
    done();
    return;
  }
  const num = loader.querySelector<HTMLElement>('[data-pf-load]');
  const bar = loader.querySelector<HTMLElement>('.pf-loader-bar span');
  const inner = loader.querySelector<HTMLElement>('.pf-loader-inner');

  lenis?.stop();
  document.body.classList.add('pf-loading');

  const counter = { v: 0 };
  const render = () => {
    if (num) num.textContent = String(Math.round(counter.v));
    if (bar) bar.style.transform = `scaleX(${counter.v / 100})`;
  };
  // Creep toward 90 while we wait; the last stretch runs once ready.
  const creep = gsap.to(counter, { v: 90, duration: LOADER_MAX_MS / 1000, ease: 'power2.out', onUpdate: render });

  const owner = gen;
  Promise.all([
    Promise.race([fontsReady(), wait(LOADER_MAX_MS)]),
    wait(LOADER_MIN_MS),
  ]).then(() => inContext(owner, () => {
    creep.kill();
    const tl = gsap.timeline();
    tl.to(counter, { v: 100, duration: 0.3, ease: 'power2.out', onUpdate: render });
    if (inner) tl.to(inner, { y: -24, opacity: 0, duration: 0.5, ease: 'power2.in' }, '+=0.08');
    tl.to(loader, {
      yPercent: -100, duration: 0.95, ease: 'expo.inOut',
      onComplete: () => retire(loader),
    }, '<0.05');
    // Run the hand-off inside the context too, so whatever it arms (hero
    // hidden state, the intro overlay) is reverted by a later destroy.
    tl.add(() => inContext(owner, () => {
      document.body.classList.remove('pf-loading');
      lenis?.start();
      done();
    }), '<0.18');
  }));
}

/* Intent picker — a one-off "what brings you here" step shown right after
   the loader curtain lifts. A brief bio orients first-time visitors, then
   their choice jumps straight to the relevant section. Skipped instantly
   (same contract as the preloader) on reduced motion, for returning visitors
   who already dismissed it, and for deep links, which already say where the
   visitor wants to go. */
function setupIntro(done: () => void, skip: boolean) {
  const intro = document.querySelector<HTMLElement>('.pf-intro');
  if (!intro || intro.hidden || skip || prefersReduced()) {
    if (intro) retire(intro);
    done();
    return;
  }

  lenis?.stop();
  document.body.classList.add('pf-loading');
  gsap.set(intro, { display: 'block', opacity: 1 });

  // Make everything behind the overlay inert while it's open, so a real modal
  // contract holds: the page underneath can't be reached by Tab, pointer, or
  // assistive tech until a choice is made. Restored when the curtain lifts.
  const backdrop = Array.from(intro.parentElement?.children ?? []).filter(
    (el): el is HTMLElement => el instanceof HTMLElement && el !== intro,
  );
  backdrop.forEach((el) => { el.inert = true; });
  const releaseBackdrop = () => backdrop.forEach((el) => { el.inert = false; });
  cleanups.push(releaseBackdrop);

  const parts = intro.querySelectorAll<HTMLElement>(
    '.pf-intro-orb, .pf-intro-eyebrow, .pf-intro-bio, .pf-intro-question, .pf-intro-options'
  );
  gsap.set(parts, { y: 16, opacity: 0, filter: 'blur(6px)' });
  gsap.to(parts, { y: 0, opacity: 1, filter: 'blur(0px)', duration: 0.8, ease: EASE_CINE, stagger: 0.08, delay: 0.1 });
  gsap.set('.pf-intro-orb', { scale: 0.5 });
  gsap.to('.pf-intro-orb', { scale: 1, duration: 1.1, ease: EASE_SPRING, delay: 0.1 });

  let dismissing = false;
  const inner = intro.querySelector<HTMLElement>('.pf-intro-inner');

  const dismiss = (targetSelector: string | null) => {
    if (dismissing) return;
    dismissing = true;
    markIntroSeen();

    const tl = gsap.timeline({
      onComplete: () => {
        retire(intro);
        releaseBackdrop();
        document.body.classList.remove('pf-loading');
        lenis?.start();
        ScrollTrigger.refresh();
        // The hero was held hidden behind the overlay — play it now so the
        // curtain lift IS the title-sequence reveal. If they jumped to a
        // section, the hero still arms itself for when they scroll back up.
        done();
        if (targetSelector) {
          const el = document.querySelector<HTMLElement>(targetSelector);
          if (el) {
            const y = el.getBoundingClientRect().top + window.scrollY;
            if (lenis) lenis.scrollTo(y, { duration: 1.1 });
            else el.scrollIntoView({ behavior: 'smooth' });
          }
        }
      },
    });
    // Content lifts and blurs away first…
    if (inner) tl.to(inner, { y: -26, opacity: 0, filter: 'blur(8px)', duration: 0.45, ease: 'power2.in' }, 0);
    // …then the whole panel curtains up off the top, a clean scene cut.
    tl.to(intro, { yPercent: -100, duration: 0.85, ease: 'expo.inOut' }, 0.18);
  };

  intro.querySelectorAll<HTMLButtonElement>('[data-pf-intro]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const choice = btn.dataset['pfIntro'];
      dismiss(choice === 'work' ? '#work' : choice === 'projects' ? '#projects' : null);
    }, on({ once: true }));
  });

  // Scroll-to-enter: a downward wheel or swipe lifts the curtain straight into
  // the page in its default order (hero → work → …), so the picker never traps
  // someone who just wants to scroll. But when the overlay is taller than the
  // viewport (e.g. the stacked cards on mobile), a downward gesture must first
  // scroll through the remaining options — only a further pull once already at
  // the bottom enters the page. When everything fits, it's "at bottom" from the
  // start, so the original single-swipe-to-enter behaviour is preserved.
  const atBottom = () => intro.scrollHeight - intro.scrollTop - intro.clientHeight <= 4;
  intro.addEventListener('wheel', (e) => {
    if (e.deltaY > 0 && atBottom()) dismiss(null);
  }, on({ passive: true }));
  let touchY = 0;
  intro.addEventListener('touchstart', (e) => { touchY = e.touches[0]?.clientY ?? 0; }, on({ passive: true }));
  intro.addEventListener('touchmove', (e) => {
    if (touchY - (e.touches[0]?.clientY ?? 0) > 8 && atBottom()) dismiss(null);
  }, on({ passive: true }));

  // Keyboard access: move focus into the dialog so the choices are reachable,
  // and let Escape skip straight through like the "just exploring" path.
  intro.querySelector<HTMLButtonElement>('[data-pf-intro="work"]')?.focus();
  intro.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { dismiss(null); return; }
    // Trap Tab within the overlay so focus can't slip to the (now inert) page
    // behind it — cycle through the choices, wrapping at both ends.
    if (e.key === 'Tab') {
      const focusable = Array.from(
        intro.querySelectorAll<HTMLButtonElement>('[data-pf-intro]'),
      );
      if (!focusable.length) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    }
  }, on());
}

/* Hero entrance, split into arm + play so it never flashes. We hide the hero
   the instant the page boots (while the loader/intro still cover it), then
   play the reveal only when the intro curtain lifts. Arming late — at curtain
   lift — let the final hero blink in for a frame before re-animating, which
   read as a double "flash". Returns the play() to hand to the intro. */
function setupHeroEntrance(): () => void {
  if (prefersReduced()) return () => {};

  const eyebrow = document.querySelector<HTMLElement>('.pf-hero .pf-eyebrow');
  const h1 = document.querySelector<HTMLElement>('.pf-hero h1');
  const sub = document.querySelector<HTMLElement>('.pf-hero-sub');
  const ctas = document.querySelector<HTMLElement>('.pf-hero-ctas');
  const words = h1 ? splitWords(h1) : [];

  // Arm: hide everything now, before the curtain ever lifts.
  if (eyebrow) gsap.set(eyebrow, { y: 14, opacity: 0, scale: 0.9, filter: 'blur(8px)' });
  if (words.length) gsap.set(words, { yPercent: 115, opacity: 0, filter: 'blur(6px)' });
  if (sub) gsap.set(sub, { y: 24, opacity: 0, filter: 'blur(8px)' });
  if (ctas) gsap.set(Array.from(ctas.children), { y: 16, opacity: 0, filter: 'blur(5px)' });

  // Play: the staggered cinematic reveal, fired when the intro dismisses.
  return () => {
    const tl = gsap.timeline({ delay: 0.05 });
    if (eyebrow) tl.to(eyebrow, { y: 0, opacity: 1, scale: 1, filter: 'blur(0px)', duration: 0.8, ease: EASE_CINE }, 0);
    if (words.length) tl.to(words, { yPercent: 0, opacity: 1, filter: 'blur(0px)', duration: 1.1, ease: EASE_CINE, stagger: 0.06 }, 0.1);
    if (sub) tl.to(sub, { y: 0, opacity: 1, filter: 'blur(0px)', duration: 0.95, ease: EASE_CINE }, 0.55);
    if (ctas) tl.to(ctas.children, { y: 0, opacity: 1, filter: 'blur(0px)', duration: 0.7, ease: EASE_CINE, stagger: 0.1 }, 0.7);
  };
}


function setupReveals() {
  reveals = [];
  revealed = new WeakSet();
  // Reduced motion: content simply stays where the markup puts it.
  if (prefersReduced()) return;

  // Big serif headings keep the masked word-rise (our most premium move),
  // now timed on mira's cine curve with a faint blur clearing per word.
  document.querySelectorAll<HTMLElement>('.pf-section-head h2, .pf-work-head h2, .pf-recog-heading, .pf-contact h2').forEach((h) => {
    const words = splitWords(h);
    gsap.set(words, { yPercent: 115, opacity: 0, filter: 'blur(5px)' });
    const play = makeReveal(h, () => gsap.to(words, { yPercent: 0, opacity: 1, filter: 'blur(0px)', duration: 1.0, ease: EASE_CINE, stagger: 0.05 }));
    ScrollTrigger.create({ trigger: h, start: 'top 88%', once: true, onEnter: play });
  });

  // Eyebrows / supporting copy: a soft blur-lift, no flip.
  document.querySelectorAll<HTMLElement>('.pf-section-tag, .pf-section-head p').forEach((el) => {
    revealLift(el, { y: 16, blur: 6, duration: 0.85, start: 'top 90%' });
  });

  // Card surfaces get the full mira fingerprint: rise + hard 3D flip +
  // scale-up + blur-to-sharp, landing on a spring overshoot.
  revealLift(Array.from(document.querySelectorAll<HTMLElement>('.pf-principle')),
    { y: 44, rotateX: 24, scale: 0.94, blur: 10, duration: 1.05, ease: EASE_SPRING, stagger: 0.1, start: 'top 86%' });

  revealLift(document.querySelector<HTMLElement>('.pf-contact-grid > div:first-child'),
    { y: 38, rotateX: 12, blur: 9, duration: 1.0 });

  const rowsWrap = document.querySelector<HTMLElement>('.pf-contact-rows');
  const contactRows = Array.from(document.querySelectorAll<HTMLElement>('.pf-contact-row'));
  if (rowsWrap && contactRows.length) {
    gsap.set(contactRows, { x: 26, opacity: 0, filter: 'blur(5px)' });
    const play = makeReveal(rowsWrap, () => gsap.to(contactRows, { x: 0, opacity: 1, filter: 'blur(0px)', duration: 0.75, ease: EASE_CINE, stagger: 0.1 }));
    ScrollTrigger.create({ trigger: rowsWrap, start: 'top 88%', once: true, onEnter: play });
  }
}

/* Pointer tilt on the active project card. While tilting, the card drops its
   CSS transform transition (.is-tilting) so GSAP drives every frame directly,
   and once it settles the inline transform is cleared so the stylesheet's
   active/inactive offsets apply again when the scrub swaps cards. */
function setupCardTilt() {
  if (isTouch() || prefersReduced()) return;
  document.querySelectorAll<HTMLElement>('.pf-proj-card').forEach((card) => {
    let rect: DOMRect | null = null;
    card.addEventListener('pointerenter', () => {
      rect = card.getBoundingClientRect();
      card.classList.add('is-tilting');
    }, on());
    card.addEventListener('pointermove', (e) => {
      if (!rect) rect = card.getBoundingClientRect();
      const px = (e.clientX - rect.left) / rect.width;
      const py = (e.clientY - rect.top) / rect.height;
      gsap.to(card, { rotateX: (py - 0.5) * -5, rotateY: (px - 0.5) * 6, transformPerspective: 900, duration: 0.45, ease: 'power2.out', overwrite: 'auto' });
    }, on());
    card.addEventListener('pointerleave', () => {
      rect = null;
      gsap.to(card, {
        rotateX: 0, rotateY: 0, duration: 0.85, ease: 'elastic.out(1,0.4)', overwrite: 'auto',
        onComplete: () => {
          gsap.set(card, { clearProps: 'transform' });
          card.classList.remove('is-tilting');
        },
      });
    }, on());
    // These tweens live outside the context and destroy kills the return
    // tween before its onComplete, so reset the card here too — otherwise a
    // remount mid-hover leaves it tilted and without its transitions.
    cleanups.push(() => {
      gsap.set(card, { clearProps: 'transform' });
      card.classList.remove('is-tilting');
    });
  });
}

function setupWordmark() {
  const wm = document.querySelector<HTMLElement>('.pf-wordmark');
  if (!wm || prefersReduced()) return;
  gsap.set(wm, { y: 50, opacity: 0, filter: 'blur(16px)' });
  ScrollTrigger.create({ trigger: wm, start: 'top 95%', once: true,
    onEnter: () => gsap.to(wm, { y: 0, opacity: 1, filter: 'blur(0px)', duration: 1.8, ease: EASE_CINE }) });
  gsap.to(wm, { yPercent: -18, ease: 'none',
    scrollTrigger: { trigger: wm, start: 'top bottom', end: 'bottom top', scrub: 1.5 } });
}

/* Hero copy drifts up and dims as you scroll into the film. Copy column
   only — the portrait keeps its own hover transform untouched. */
function setupHeroParallax() {
  if (prefersReduced() || isTouch()) return;
  const copy = document.querySelector<HTMLElement>('.pf-hero-copy');
  if (!copy) return;
  gsap.to(copy, {
    yPercent: -16, opacity: 0.15, ease: 'none',
    scrollTrigger: { trigger: '.pf-hero', start: 'top top', end: 'bottom top', scrub: true },
  });
}

/* One persistent gold particle sphere lives in a fixed stage behind all
   content and morphs as you scroll the site (mira-style): each major section
   sets a discrete morph state, and the sphere eases between forms (calm →
   rippling → turbulent → swollen). Skipped on touch / reduced-motion / no-WebGL. */
function setupSphereStage() {
  const el = document.querySelector<HTMLElement>('.pf-sphere-stage');
  if (!el || isTouch() || prefersReduced() || !hasWebGL()) return;
  const owner = gen;
  import('./portfolio-sphere').then(({ PortfolioSphere }) => {
    if (owner !== gen) return; // destroyed while the chunk loaded
    try { PortfolioSphere.mount(el); } catch { return; }
    pageSphere = PortfolioSphere;
    inContext(owner, setupSphereMorph);
  }).catch(() => { /* WebGL unavailable — page just shows the CSS backdrop */ });
}

/* Map each section to a morph state. As a section's midline crosses the
   viewport center, the sphere is told to morph to that section's form. */
function setupSphereMorph() {
  const stages: Array<[string, number]> = [
    ['#top', 0],          // hero — calm, faint wave
    ['#work', 1],         // selected work — rippling
    ['#projects', 2],     // building — turbulent
    ['#principles', 3],   // principles — swollen scatter
    ['#recognition', 4],  // recognition — grand
    ['#contact', 4],      // contact — grand finale
  ];
  stages.forEach(([sel, state]) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) return;
    ScrollTrigger.create({
      trigger: el, start: 'top center', end: 'bottom center',
      onToggle: (self) => { if (self.isActive) pageSphere?.setMorphState(state); },
    });
  });
}

/* Selected work scrolls horizontally while the section is pinned (desktop);
   on mobile the panels just stack and reveal vertically. */
function setupHorizontalWork() {
  const section = document.querySelector<HTMLElement>('.pf-work');
  const track = document.querySelector<HTMLElement>('.pf-work-track');
  const dots = gsap.utils.toArray<HTMLElement>('.pf-work-dot');
  if (!section || !track) return;

  const panelCount = Math.max(1, gsap.utils.toArray('.pf-wpanel').length);
  const setActiveDot = (progress: number) => {
    const i = Math.min(panelCount - 1, Math.floor(progress * panelCount));
    dots.forEach((d, idx) => {
      if (idx === i) d.setAttribute('data-active', 'true');
      else d.removeAttribute('data-active');
    });
  };

  const mm = gsap.matchMedia();
  mm.add('(min-width: 821px) and (prefers-reduced-motion: no-preference)', () => {
    const amount = () => Math.max(0, track.scrollWidth - window.innerWidth);
    const tween = gsap.to(track, { x: () => -amount(), ease: 'none' });
    const st = ScrollTrigger.create({
      trigger: section, start: 'top top', end: () => '+=' + amount(),
      pin: true, scrub: 1, anticipatePin: 1, invalidateOnRefresh: true, refreshPriority: 2, animation: tween,
      onUpdate: (self) => {
        pageSphere?.setProgress(self.progress);
        setActiveDot(self.progress);
      },
    });

    // Reveal each panel's content as it scrolls into view *horizontally*
    // (containerAnimation ties the trigger to the track tween), and float the
    // giant index number on its own depth plane for a parallax layer.
    const cleanups: Array<() => void> = [];
    gsap.utils.toArray<HTMLElement>('.pf-wpanel').forEach((panel, i) => {
      const body = panel.querySelector<HTMLElement>('.pf-wpanel-body');
      const num = panel.querySelector<HTMLElement>('.pf-wpanel-num');
      // Panel 1 is already on screen when the pin engages — reveal it with the
      // hero entrance rather than a containerAnimation trigger (which can miss
      // at progress 0). Panels 2+ flip in as they scroll across.
      if (body && i === 0) {
        gsap.fromTo(body, { opacity: 0, y: 40, rotateX: 14, filter: 'blur(12px)', transformPerspective: 1200, transformOrigin: '50% 100%' },
          { opacity: 1, y: 0, rotateX: 0, filter: 'blur(0px)', duration: 1.0, ease: EASE_CINE, delay: 0.15 });
      } else if (body) {
        gsap.set(body, { opacity: 0, y: 40, rotateX: 18, filter: 'blur(12px)', transformPerspective: 1200, transformOrigin: '50% 100%' });
        const t = ScrollTrigger.create({
          trigger: panel, containerAnimation: tween, start: 'left 78%', once: true,
          onEnter: () => gsap.to(body, { opacity: 1, y: 0, rotateX: 0, filter: 'blur(0px)', duration: 1.0, ease: EASE_CINE }),
        });
        cleanups.push(() => t.kill());
      }
      if (num) {
        const t = gsap.fromTo(num, { xPercent: 14 }, {
          xPercent: -14, ease: 'none',
          scrollTrigger: { trigger: panel, containerAnimation: tween, start: 'left right', end: 'right left', scrub: true },
        });
        cleanups.push(() => t.scrollTrigger?.kill());
      }
    });

    return () => { cleanups.forEach((c) => c()); st.kill(); tween.kill(); };
  });

  // Narrow screens: the panels stack, so each simply rises in as it enters.
  // Under reduced motion they're left static (no query matches).
  mm.add('(max-width: 820px) and (prefers-reduced-motion: no-preference)', () => {
    const panels = gsap.utils.toArray<HTMLElement>('.pf-wpanel');
    panels.forEach((p) => {
      gsap.set(p, { y: 36, opacity: 0 });
      ScrollTrigger.create({ trigger: p, start: 'top 86%', once: true,
        onEnter: () => gsap.to(p, { y: 0, opacity: 1, duration: 0.8, ease: 'expo.out' }) });
    });
  });
}

/* Projects — mira's "Who benefits" treatment: pin the stage and cross-fade
   the active card + orbit node as you scrub through the trio. */
function setupProjectsStage() {
  const pin = document.querySelector<HTMLElement>('.pf-proj-pin');
  const cards = gsap.utils.toArray<HTMLElement>('.pf-proj-card');
  const nodes = gsap.utils.toArray<HTMLElement>('.pf-proj-orbit-node');
  if (!pin || !cards.length) return;

  /* Only the active card is visible, so only its links belong in the Tab
     order: a keyboard user must never land focus on an invisible link. The
     inactive cards stay in the accessibility tree, though, so a screen reader
     reading the section still hears all three projects. */
  const links = cards.map((c) => Array.from(c.querySelectorAll<HTMLElement>('a[href], button')));
  const syncFocus = () => cards.forEach((c, idx) => {
    const active = c.getAttribute('data-active') === 'true';
    links[idx]!.forEach((l) => { if (active) l.removeAttribute('tabindex'); else l.setAttribute('tabindex', '-1'); });
  });
  const setActive = (i: number) => {
    cards.forEach((c, idx) => idx === i ? c.setAttribute('data-active', 'true') : c.removeAttribute('data-active'));
    nodes.forEach((n, idx) => idx === i ? n.setAttribute('data-active', 'true') : n.removeAttribute('data-active'));
    syncFocus();
  };
  syncFocus(); // the markup starts with the first card active
  cleanups.push(() => links.flat().forEach((l) => l.removeAttribute('tabindex')));

  const mm = gsap.matchMedia();
  mm.add('(prefers-reduced-motion: no-preference)', () => {
    const st = ScrollTrigger.create({
      trigger: pin, start: 'top top', end: `+=${cards.length * 60}%`,
      pin: true, scrub: 1, anticipatePin: 1,
      onUpdate: (self) => setActive(Math.min(cards.length - 1, Math.floor(self.progress * cards.length))),
    });
    // Tapping an orbit node scrolls the pinned scrub so that project lands
    // active, instead of the node being a dead decoration. The handlers are
    // scoped to this branch, so switching reduced motion on/off mid-visit
    // never leaves both branches' handlers attached.
    const branch = new AbortController();
    const onNode = (i: number) => {
      const y = st.start + ((i + 0.5) / cards.length) * (st.end - st.start);
      if (lenis) lenis.scrollTo(y, { duration: 0.9 });
      else window.scrollTo({ top: y, behavior: 'smooth' });
    };
    nodes.forEach((node, i) => node.addEventListener('click', () => onNode(i), { signal: branch.signal }));
    return () => { branch.abort(); st.kill(); };
  });
  // Reduced motion: the stage isn't pinned, so just swap the visible card.
  mm.add('(prefers-reduced-motion: reduce)', () => {
    setActive(0);
    const branch = new AbortController();
    nodes.forEach((node, i) => node.addEventListener('click', () => setActive(i), { signal: branch.signal }));
    return () => branch.abort();
  });
}

/* Scene transitions — draw a gold "scene cut" rule across the top edge of
   each major section as it enters, so scrolling reads as cuts between shots
   rather than one continuous scroll. Cheap (one transform per section) and
   safe alongside the pinned sections, since the line lives inside each
   section and only animates on first enter. */
function setupSceneTransitions() {
  if (prefersReduced()) return;
  const sections = gsap.utils.toArray<HTMLElement>(
    '.pf-work, .pf-proj-section, .pf-principles-section, .pf-recog-section, .pf-contact'
  );
  sections.forEach((section) => {
    // One rule per section, even across re-inits; ours to remove on destroy.
    section.querySelectorAll(':scope > .pf-scene-cut').forEach((old) => old.remove());
    const cut = document.createElement('span');
    cut.className = 'pf-scene-cut';
    cut.setAttribute('aria-hidden', 'true');
    section.prepend(cut);
    cleanups.push(() => cut.remove());
    ScrollTrigger.create({
      trigger: section, start: 'top 92%', once: true,
      // Sweep the rule across, then fade it fully out — leaving it on screen
      // would strand a persistent gold bar at the top of pinned sections,
      // which hold their top edge under the nav for the whole pin.
      onEnter: () => gsap.fromTo(cut,
        { scaleX: 0, opacity: 1 },
        { scaleX: 1, duration: 1.1, ease: 'expo.out',
          onComplete: () => gsap.to(cut, { opacity: 0, duration: 0.6, ease: 'power2.out', delay: 0.15 }) }),
    });
  });
}

/* Heading drift — the big section headings ride a hair slower than the
   scroll, a parallax depth cue that makes each section feel layered. Kept
   small and desktop-only so headings never ride up under the floating nav. */
function setupHeadingParallax() {
  const mm = gsap.matchMedia();
  mm.add('(min-width: 821px) and (prefers-reduced-motion: no-preference)', () => {
    const tweens = gsap.utils.toArray<HTMLElement>('.pf-section-head').map((head) => {
      // Skip pinned-section heads — they're already choreographed by their
      // own pin timeline, and parallax would fight the pin.
      if (head.closest('.pf-work, .pf-proj-section, .pf-recog-section')) return null;
      return gsap.fromTo(head, { y: 14 }, {
        y: -14, ease: 'none',
        scrollTrigger: { trigger: head.parentElement ?? head, start: 'top bottom', end: 'bottom top', scrub: true },
      });
    });
    return () => tweens.forEach((t) => t?.scrollTrigger?.kill());
  });
}

function setupNav() {
  const nav = document.querySelector<HTMLElement>('.pf-nav');
  if (!nav) return;
  if (!prefersReduced()) gsap.from(nav, { y: -40, opacity: 0, duration: 1.0, delay: 0.05, ease: 'expo.out' });
  ScrollTrigger.create({ start: 'top -40', end: 'max',
    onUpdate: (self) => nav.classList.toggle('scrolled', self.scroll() > 40) });

  const links = gsap.utils.toArray<HTMLAnchorElement>('.pf-nav-links a');
  if (!links.length) return;
  links.forEach((link) => {
    const id = link.getAttribute('href');
    const target = id ? document.querySelector<HTMLElement>(id) : null;
    if (!target) return;
    ScrollTrigger.create({
      trigger: target, start: 'top center', end: 'bottom center',
      onToggle: (self) => { if (self.isActive) link.setAttribute('aria-current', 'true'); else link.removeAttribute('aria-current'); },
    });
  });
}

export function initPortfolioMotion() {
  // Never stack two inits (e.g. a hot reload without the effect cleanup).
  if (ctx) destroyPortfolioMotion();
  const owner = ++gen;
  ac = new AbortController();
  cleanups = [];
  // Read the deep link before anything can scroll or rewrite the URL.
  const target = hashTarget();

  /* Deep-link landing. The jump happens at the hand-off, but a webfont swap
     can still reflow the page after it — fonts can outlast the loader's cap,
     and reduced motion skips the loader entirely — so every later re-measure
     lands again, until the visitor takes over the scroll themselves. Browsers
     without scroll anchoring would otherwise be left short of the section. */
  let landed = false;
  let visitorScrolled = false;
  const takeOver = () => { visitorScrolled = true; };
  const land = () => {
    if (!target || visitorScrolled) return;
    jumpTo(target);
    ScrollTrigger.update();
    if (!landed) {
      // Only now does input mean the visitor is steering. While the loader is
      // up the page can't scroll, so a tap, wheel or key press then must not
      // cancel the first landing — that would leave them at the top.
      (['wheel', 'touchstart', 'pointerdown', 'keydown'] as const).forEach((type) =>
        window.addEventListener(type, takeOver, on({ once: true, passive: true })));
    }
    landed = true;
  };
  const remeasure = () => {
    if (owner !== gen) return;
    ScrollTrigger.refresh();
    if (landed) land();
  };

  ctx = gsap.context(() => {
    // Arm the hero hidden first, while the loader covers it. Arming splits the
    // h1 into word spans, which are taller than its own line-height, so it
    // must happen before anything below measures the layout — pins and the
    // deep-link jump included — or they'd all be ~20px off. The returned
    // play() runs when the intro lifts (or at once when it's skipped).
    const playHero = setupHeroEntrance();
    setupLenis();
    setupCursor();
    setupNav();
    setupWebGL();
    setupProgress();
    setupReveals();
    setupCardTilt();
    setupSpotlight();
    setupMagnetic();
    setupWordmark();
    setupHeroParallax();
    setupSphereStage();
    setupHorizontalWork();
    setupProjectsStage();
    setupSceneTransitions();
    setupHeadingParallax();
    setupPreloader(() => {
      // Re-measure against the now-unlocked, font-loaded layout so reveals
      // and pins fire correctly. A deep link lands on its section only now:
      // pin spacers change every offset below them, so any earlier jump
      // would miss. Then force-reveal anything already scrolled past.
      ScrollTrigger.refresh();
      land();
      kickPassedReveals();
      // The hero entrance doubles as the title-sequence reveal when the
      // intro curtain lifts; when the intro is skipped it plays at once.
      setupIntro(playHero, Boolean(target) || introSeen());
    });
  });

  // Pinned/horizontal sections depend on final layout — re-measure (and
  // re-land a deep link) once the webfonts and the window have settled; both
  // can finish after the loader's cap, or after reduced motion's instant start.
  window.addEventListener('load', remeasure, on({ once: true }));
  fontsReady().then(remeasure);
}

export function destroyPortfolioMotion() {
  gen++; // strands any async work the previous init still has in flight
  ac.abort();
  if (lenisRaf !== null) { cancelAnimationFrame(lenisRaf); lenisRaf = null; }
  lenis?.destroy(); lenis = null;
  if (backdrop) { backdrop.destroy(); backdrop = null; }
  if (pageSphere) { pageSphere.destroy(); pageSphere = null; }
  // Revert everything the context recorded (inline styles, pins, matchMedia
  // branches and their cleanups), then sweep up anything created outside it.
  ctx?.revert(); ctx = null;
  ScrollTrigger.getAll().forEach((t) => t.kill());
  gsap.globalTimeline.clear();
  cleanups.forEach((fn) => fn());
  cleanups = [];
  document.body.classList.remove('pf-loading');
}
