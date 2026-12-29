// Original vector marks and seeded review images. No remote fonts or media.
const art = (() => {
  const lines = {
    home: 'M3 10 12 3l9 7v10H3Z M9 20v-7h6v7',
    switcher: 'M3 7h9m5 0h4M3 17h4m5 0h9 M17 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M12 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
    book: 'M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14',
    map: 'M3 5h11v4H3zM9 12h12v4H9zM3 19h6',
    moon: 'M20.5 14A9 9 0 0 1 10 3.5a9 9 0 1 0 10.5 10.5Z',
    sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.5 1.5m13 13L20 20M4 20l1.5-1.5m13-13L20 4',
    chat: 'M5 4h14q2 0 2 2v10q0 2-2 2H9l-5 3v-3q-2 0-2-2V7q0-3 3-3ZM7 10v2m3-4v6m3-5v4m3-3v2',
    radar: 'M20 12a8 8 0 1 1-8-8m4 8a4 4 0 1 1-4-4m0 4 8-8m-1 0h1v1',
    cube: 'M12 2 3 7v10l9 5 9-5V7ZM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5',
    loop: 'M8 5h8a5 5 0 0 1 5 5m0 0-3-3m3 3 2-4M16 19H8a5 5 0 0 1-5-5m0 0 3 3m-3-3-2 4M12 8l4 4-4 4-4-4Z'
  };
  const icon = name => `<svg class="icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${lines[name]}"/></svg>`;
  const landscape = `<svg class="landscape" aria-hidden="true" viewBox="0 0 500 130">
    <circle cx="342" cy="49" r="34" fill="var(--sun)"/>
    <path fill="var(--sky)" d="M45 114Q98 68 143 76T258 58T365 66Q435 8 486 95L492 117Z"/>
    <path fill="var(--land)" d="M20 117Q98 109 162 83T320 87T445 80Q466 85 497 117Z"/>
    <path fill="var(--forest)" d="M4 118Q138 62 266 103Q336 111 400 82T494 118Z"/>
    <path fill="var(--paper)" d="M136 119Q163 98 226 99T307 88Q318 104 230 104T176 119Z"/>
    <g fill="var(--forest)">${[75,93,104,387,410,426,464].map((x,i)=>`<path transform="translate(${x} ${i<3?102:89}) scale(${.62+(i%3)*.24})" d="M0-54-9-30h4l-8 17h6L-17 1h34L7-13h6L5-30h4Z"/>`).join('')}</g>
    <path fill="var(--paper)" d="M256 68h42v23h-42z"/><path fill="var(--forest)" d="m249 70 15-16h30l11 16zm14 8h6v13h-6zm17 0h9v7h-9z"/>
    <path d="M178 36q7-2 12 5 3-8 11-9m9-10q5 0 8 4 2-5 8-6" fill="none" stroke="var(--ink)" stroke-width="2"/>
  </svg>`;
  const scenes = [
    `<circle cx="376" cy="105" r="53" fill="peachpuff"/>
     <path d="M0 190 130 94l72 56 59-24 110 59 108-50 97 55 64-27v197H0Z" fill="slateblue"/>
     <path d="M0 207 146 149l129 70 50-24 77 12 128-56 110 43v166H0Z" fill="darkslateblue"/>
     <path d="M0 230Q220 201 320 228T640 216V360H0Z" fill="midnightblue"/>
     <path d="M270 239h138m-112 12h135m-109 13h61" stroke="mediumpurple" stroke-width="4"/>
     <g fill="lavender"><circle cx="137" cy="68" r="3"/><circle cx="200" cy="33" r="2"/><circle cx="567" cy="75" r="3"/></g>`,
    `<path d="M0 79L650 246M110 0l108 360M490 0l-160 360M0 245l640-94M0 50l640 80M239 0l350 360" stroke="darkslategrey" stroke-width="19"/>
     <circle cx="320" cy="170" r="125" fill="mediumaquamarine" fill-opacity=".2" stroke="aquamarine" stroke-width="3"/>
     <path d="m145 220 100-70 74 20 71-91 88 48" stroke="aquamarine" stroke-width="8" fill="none"/>
     <circle cx="320" cy="170" r="11" fill="white"/>`,
    `<path d="M0 260 320 140 640 260 320 360Z" fill="slategray"/>
     <path d="M320 45 180 106l140 71 140-71Z" fill="peachpuff"/>
     <path d="M180 106v128l140 73V177Z" fill="sandybrown"/><path d="M460 106v128l-140 73V177Z" fill="peru"/>`,
    `<path d="M70 160H566M320 100v135" stroke="cornflowerblue" stroke-width="4"/>
     ${[102,320,538].map(x=>`<circle cx="${x}" cy="160" r="47" fill="royalblue" stroke="lightblue" stroke-width="3"/>`).join('')}
     <circle cx="320" cy="160" r="22" fill="lightblue"/>`
  ];
  function image(p,old=false) {
    return `<svg class="scene" role="img" aria-label="${p.name} ${old?'이전':'현재'} 예시 화면" viewBox="0 0 640 360">
      <rect width="640" height="360" fill="${p.id===0?'mediumpurple':'var(--image)'}"/>${scenes[p.id]}
      <g font-family="Malgun Gothic, sans-serif" font-size="23" fill="white">
        <rect x="24" y="22" width="184" height="44" rx="12" fill="var(--image)" opacity=".87"/>
        <text x="42" y="52">${p.preview}</text>
        <g transform="translate(${old?90:0} ${old?-62:0})">
          <rect x="109" y="286" width="422" height="50" rx="10" fill="var(--image)"/>
          <text x="320" y="319" text-anchor="middle">${p.caption}</text>
        </g>
      </g></svg>`;
  }
  return {icon,landscape,image};
})();
