import { describe, expect, it } from "vitest";
import { ICON, THUMB, iconUrlWithRev, img, spellIconUrl, thumb } from "./html";

describe("icon URLs", () => {
  it("point at the app's own icon protocol, not an external host", () => {
    expect(ICON(266)).toBe("http://icon.localhost/champion/266.png");
    expect(spellIconUrl("summoner_flash.png")).toBe("http://icon.localhost/spell/summoner_flash.png");
  });

  it("gives small cells the thumbnail and big art the full portrait, both with a fallback letter", () => {
    expect(THUMB(266)).toBe("http://icon.localhost/thumb/266.png");
    expect(thumb(1, "安妮")).toBe('<img src="http://icon.localhost/thumb/1.png" data-n="安妮" alt="" decoding="async">');
    expect(img(1, "<安妮>")).toBe('<img src="http://icon.localhost/champion/1.png" data-n="&lt;安妮&gt;" alt="" decoding="async">');
  });

  it("replaces the revision instead of stacking query strings", () => {
    expect(iconUrlWithRev("http://icon.localhost/champion/1.png", 1)).toBe("http://icon.localhost/champion/1.png?r=1");
    expect(iconUrlWithRev("http://icon.localhost/champion/1.png?r=1", 2)).toBe(
      "http://icon.localhost/champion/1.png?r=2"
    );
  });
});
