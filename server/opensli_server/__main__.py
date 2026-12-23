from __future__ import annotations

import argparse
import logging

import uvicorn

from . import config as config_module
from .app import create_app


def main() -> None:
    parser = argparse.ArgumentParser(prog="opensli-server", description="OpenSLI engine server")
    parser.add_argument("--config", help="model configuration (default: $OPENSLI_CONFIG or ./models.local.toml)")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8200)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    try:
        cfg = config_module.load(args.config)
    except FileNotFoundError as e:
        parser.error(str(e))
    if not cfg.recognition and not cfg.synthesis:
        logging.getLogger("opensli").warning(
            "no engines configured: copy models.example.toml to models.local.toml and point it at your models"
        )
    uvicorn.run(create_app(cfg), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
