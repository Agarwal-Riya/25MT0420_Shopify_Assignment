/*
 * <mcl-slider> — horizontal slider for the Multi-content listing section.
 * - One instance per section; all queries are scoped to `this`, never `document`, so several
 *   sections on one page don't interfere.
 * - Listeners are added in connectedCallback and removed in disconnectedCallback, so the theme
 *   editor re-rendering a section doesn't stack duplicate handlers.
 * - Native scrolling does the work (touch swipe, trackpad, keyboard on the focused track, scroll-snap);
 *   the arrows just call scrollBy() one "page" of cards at a time.
 * - No dependencies.
 */
(() => {
  if (customElements.get('mcl-slider')) return; // the script tag is repeated per section instance

  const EDGE_TOLERANCE = 2; // px, absorbs sub-pixel rounding

  class MclSlider extends HTMLElement {
    connectedCallback() {
      this.track = this.querySelector(':scope .mcl__track');
      if (!this.track || !this.hasAttribute('data-slider')) return;
      this.prevButton = this.querySelector(':scope > .mcl__controls [data-direction="prev"]');
      this.nextButton = this.querySelector(':scope > .mcl__controls [data-direction="next"]');

      this.onPrev = () => this.scrollPage(-1);
      this.onNext = () => this.scrollPage(1);
      this.onScroll = () => this.scheduleUpdate();
      this.onBlockSelect = (event) => this.revealItem(event.target);

      this.prevButton?.addEventListener('click', this.onPrev);
      this.nextButton?.addEventListener('click', this.onNext);
      this.track.addEventListener('scroll', this.onScroll, { passive: true });
      // Theme editor: scroll the selected block (page card) into view.
      this.addEventListener('shopify:block:select', this.onBlockSelect);

      this.resizeObserver = new ResizeObserver(this.onScroll);
      this.resizeObserver.observe(this.track);
      this.update();
    }

    disconnectedCallback() {
      this.prevButton?.removeEventListener('click', this.onPrev);
      this.nextButton?.removeEventListener('click', this.onNext);
      this.track?.removeEventListener('scroll', this.onScroll);
      this.removeEventListener('shopify:block:select', this.onBlockSelect);
      this.resizeObserver?.disconnect();
      if (this.frame) cancelAnimationFrame(this.frame);
    }

    get isRtl() {
      return getComputedStyle(this.track).direction === 'rtl';
    }

    get gap() {
      return parseFloat(getComputedStyle(this.track).columnGap) || 0;
    }

    // Width of one card plus the gap: the distance between two card starts.
    get step() {
      const first = this.track.querySelector(':scope > .mcl__item');
      return first ? first.getBoundingClientRect().width + this.gap : this.track.clientWidth;
    }

    scrollPage(direction) {
      const step = this.step;
      // N cards fill N*step - gap pixels, so add one gap back before dividing.
      const fullyVisible = Math.max(1, Math.floor((this.track.clientWidth + this.gap + 1) / step));
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      this.track.scrollBy({
        left: direction * (this.isRtl ? -1 : 1) * step * fullyVisible,
        behavior: reduceMotion ? 'auto' : 'smooth',
      });
    }

    revealItem(target) {
      const item = target.closest?.('.mcl__item');
      if (item && this.track.contains(item)) item.scrollIntoView({ block: 'nearest', inline: 'start' });
    }

    scheduleUpdate() {
      if (this.frame) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = null;
        this.update();
      });
    }

    update() {
      const maxScroll = this.track.scrollWidth - this.track.clientWidth;
      const position = Math.abs(this.track.scrollLeft); // RTL scrollLeft is negative
      const overflowing = maxScroll > EDGE_TOLERANCE;
      this.toggleAttribute('data-overflowing', overflowing);
      this.setDisabled(this.prevButton, !overflowing || position <= EDGE_TOLERANCE, this.nextButton);
      this.setDisabled(this.nextButton, !overflowing || position >= maxScroll - EDGE_TOLERANCE, this.prevButton);
    }

    setDisabled(button, disabled, other) {
      if (!button || button.disabled === disabled) return;
      // Don't strand keyboard focus on a button that is about to become disabled.
      if (disabled && document.activeElement === button && other && !other.disabled) other.focus();
      button.disabled = disabled;
    }
  }

  customElements.define('mcl-slider', MclSlider);
})();
