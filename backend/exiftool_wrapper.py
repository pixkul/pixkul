from exiftool import ExifToolHelper
from config import EXIFTOOL_PATH


def extract_batch_metadata(file_paths, batch_size=200):
    with ExifToolHelper(
        executable=EXIFTOOL_PATH,
        encoding="utf-8",              # Force UTF-8 decode of exiftool's
                                        # stdout (was defaulting to cp1252/"charmap"
                                        # on Windows, causing decode errors on paths
                                        # with non-ASCII chars, e.g. curly quotes in
                                        # "Rahul's iPhone")
    ) as et:
        for i in range(0, len(file_paths), batch_size):
            batch = file_paths[i:i + batch_size]
            try:
                results = et.get_metadata(
                    batch,
                    params=["-n", "-charset", "utf8", "-charset", "filename=utf8"],
                )
            except Exception:
                results = []
                for f in batch:
                    try:
                        results.extend(et.get_metadata(
                            [f],
                            params=["-n", "-charset", "utf8", "-charset", "filename=utf8"],
                        ))
                    except Exception as e2:
                        results.append({"SourceFile": f, "__error__": str(e2)})
            for r in results:
                yield r.get("SourceFile"), r
