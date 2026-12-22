import "./homeWallpaper.css";
const mana = new URL("../mana-idle.png", import.meta.url).href;

export function HomeWallpaper({ empty, paused }: { empty: boolean; paused: boolean }) {
  return <div aria-hidden="true" className="mana-wallpaper" data-empty={empty} data-paused={paused}>
    <div className="mana-orbit">
      <svg viewBox="0 0 300 300" fill="none" stroke="currentColor">
        <circle cx="150" cy="150" r="122" strokeDasharray="1 8" />
        <path d="M34 150a116 116 0 0 1 116-116M266 150a116 116 0 0 1-116 116"/>
        <path fill="currentColor" d="m47 72 4 11 11 4-11 4-4 11-4-11-11-4 11-4zM243 193l3 8 8 3-8 3-3 8-3-8-8-3 8-3z"/>
      </svg>
      <img src={mana} alt="" />
    </div>
  </div>;
}
