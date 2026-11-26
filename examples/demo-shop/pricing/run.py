"""Quote a cart against a real Flagsmith, to see what the pricing service does.

    pip install openfeature-provider-flagsmith
    FLAGSMITH_HOST=http://localhost:8000 python pricing/run.py <environment key>
"""

import os
import sys

from flagsmith import Flagsmith
from openfeature import api
from openfeature_flagsmith.provider import FlagsmithProvider

from pricing import quote

host = os.environ.get("FLAGSMITH_HOST", "http://localhost:8000").rstrip("/")
api.set_provider(FlagsmithProvider(client=Flagsmith(environment_key=sys.argv[1], api_url=f"{host}/api/v1/")))

details = api.get_client().get_integer_details("discount_percent", 0)
error = f", {details.error_code}: {details.error_message}" if details.error_code else ""
print(f"discount_percent -> {details.value!r} ({details.reason}{error})")
print("quote(100.00) ->", quote(100.00, "shopper-1"))
