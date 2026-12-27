"""Draw the Steady Carry Perps avatar: a calm, stepped equity line over a
balanced long/short bar pair, on deep navy. Pure Pillow, no external assets."""

from PIL import Image, ImageDraw

SIZE = 512
NAVY = (10, 25, 47)
TEAL = (45, 212, 191)
AMBER = (251, 191, 36)
SLATE = (100, 116, 139)
WHITE = (248, 250, 252)

img = Image.new("RGB", (SIZE, SIZE), NAVY)
d = ImageDraw.Draw(img, "RGBA")

# Soft concentric rings, like a risk dial.
for r, alpha in [(210, 36), (165, 48), (120, 60)]:
    d.ellipse([256 - r, 256 - r, 256 + r, 256 + r], outline=(45, 212, 191, alpha), width=3)

# Balanced long (teal, right) / short (slate, left) bars around a centre line.
d.line([(256, 110), (256, 402)], fill=(248, 250, 252, 90), width=4)
for y, left, right in [(150, 150, 362), (205, 180, 332), (260, 205, 307)]:
    d.rounded_rectangle([left, y, 248, y + 26], radius=13, fill=SLATE)
    d.rounded_rectangle([264, y, right, y + 26], radius=13, fill=TEAL)

# Stepped, steadily rising equity line with an amber endpoint.
points = [(92, 392), (172, 392), (172, 356), (252, 356), (252, 322),
          (332, 322), (332, 288), (420, 288)]
d.line(points, fill=WHITE, width=14, joint="curve")
for x, y in points[::2]:
    d.ellipse([x - 11, y - 11, x + 11, y + 11], fill=WHITE)
d.ellipse([420 - 17, 288 - 17, 420 + 17, 288 + 17], fill=AMBER)

img.save("assets/avatar.png")
print("wrote assets/avatar.png", img.size)
