# Run only via the opt-in test, in its new, empty scratch directory and private profile.
# No document arguments or external assets: everything below is synthetic.
from pathlib import Path
from gi.repository import Gegl, Gio, Gimp


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def fixture():
    root = Path.cwd()
    require(not any(root.iterdir()), "expected an empty fixture directory")
    mode = Gimp.RunMode.NONINTERACTIVE

    def file(name):
        return Gio.File.new_for_path(str(root / name))

    def save(image, name):
        require(Gimp.file_save(mode, image, file(name), None), "could not save " + name)

    def paint(layer, color):
        require(Gimp.context_set_foreground(Gegl.Color.new(color)), "could not select foreground")
        require(layer.edit_fill(Gimp.FillType.FOREGROUND), "could not fill named layer")

    def reopen(name):
        image = Gimp.file_load(mode, file(name))
        require(image is not None, "could not reopen " + name)
        require((image.get_width(), image.get_height()) == (32, 32), "wrong canvas: " + name)
        layers = image.get_layers()
        require([layer.get_name() for layer in layers] == ["Accent", "Background"],
                "expected two editable named layers: " + name)
        require([(layer.get_width(), layer.get_height()) for layer in layers] == [(16, 16), (32, 32)],
                "unexpected layer dimensions: " + name)
        return image, layers[0]

    image = Gimp.Image.new(32, 32, Gimp.ImageBaseType.RGB)
    background = Gimp.Layer.new(image, "Background", 32, 32, Gimp.ImageType.RGBA_IMAGE, 100.0,
                                Gimp.LayerMode.NORMAL)
    require(image.insert_layer(background, None, 0), "could not insert Background")
    require(background.fill(Gimp.FillType.WHITE), "could not fill Background")
    accent = Gimp.Layer.new(image, "Accent", 16, 16, Gimp.ImageType.RGBA_IMAGE, 100.0,
                            Gimp.LayerMode.NORMAL)
    require(image.insert_layer(accent, None, 0), "could not insert Accent")
    require(accent.set_offsets(8, 8), "could not position Accent")
    paint(accent, "#f5b041")
    save(image, "original.xcf")
    image.delete()

    original, accent = reopen("original.xcf")
    save(original, "original.png")
    paint(accent, "#1abc9c")
    save(original, "revised.xcf")
    original.delete()

    revised, _ = reopen("revised.xcf")
    save(revised, "revised.png")
    revised.delete()
    print("FF_GIMP_NAMED_LAYER_REOPEN_OK", flush=True)


fixture()
