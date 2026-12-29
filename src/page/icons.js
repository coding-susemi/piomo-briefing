/* omo-briefing icons: the Lucide symbols src/render.mjs inlines once per page (<symbol id="i-<name>">, PAGE_ICONS).
 * Classic script (file:// safe, no modules), loaded before the other page scripts; they draw icons in their templates.
 *   g.BriefIcons.icon(name, cls?) -> '<svg class="ic[ cls]" aria-hidden="true" focusable="false"><use href="#i-<name>"></use></svg>'
 *     decorative: the text or the aria-label beside it says what it is. name and cls are the scripts' own constants.
 *     cls: page.css size modifiers ic-xs / ic-sm / ic-md / ic-rail, ic-fill (the favourite star when on), ic-sel (the
 *     selected rail item); without one an icon is a little taller than the text around it.
 *   g.BriefIcons.brand(cls?) -> '<svg class="ic[ cls]" aria-hidden="true" focusable="false"><use href="#brand-omo-cat"></use></svg>'
 *     the OmO Cat brand mark from render.mjs's separate #brand-sprite (never the Lucide #icon-sprite).
 *   g.BriefIcons.timed(text) -> html   a status line render.mjs writes ('전달됨 <stopwatch>09:12'), escaped, with its
 *     stopwatch (U+23F1) drawn as the clock icon. */
(function (g) {
  'use strict';

  function esc(v) {
    return String(v).replace(/[&<>"'`]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c];
    });
  }
  // class tokens only, escaped: a non-string or anything that could leave the attribute is dropped
  function clsAttr(cls) {
    if (typeof cls !== 'string') return '';
    var s = cls.trim();
    return /^[a-zA-Z0-9_-]+(?: +[a-zA-Z0-9_-]+)*$/.test(s) ? ' ' + esc(s) : '';
  }
  function icon(name, cls) {
    return '<svg class="ic' + clsAttr(cls) + '" aria-hidden="true" focusable="false"><use href="#i-' + name + '"></use></svg>';
  }
  function brand(cls) {
    return '<svg class="ic' + clsAttr(cls) + '" aria-hidden="true" focusable="false"><use href="#brand-omo-cat"></use></svg>';
  }
  function timed(text) { return esc(text).split('\u23F1').join(icon('clock', 'ic-xs')); }

  g.BriefIcons = { icon: icon, brand: brand, timed: timed };
})(typeof globalThis !== 'undefined' ? globalThis : this);
