"""Log every flow mitmproxy sees, with full headers and bodies, to a JSONL file."""
import json, os, time
from mitmproxy import http

OUT = os.environ.get("FLOW_LOG", "/home/user/.capy/work/ccode/flows.jsonl")

REDACT = {"authorization", "x-api-key", "api-key", "cookie", "set-cookie", "proxy-authorization"}

def redact(headers):
    out = []
    for k, v in headers.items():
        if k.lower() in REDACT:
            out.append([k, v[:24] + "…[redacted len=%d]" % len(v)])
        else:
            out.append([k, v])
    return out

def record(f: http.HTTPFlow, phase: str):
    entry = {
        "ts": time.time(),
        "phase": phase,
        "method": f.request.method,
        "scheme": f.request.scheme,
        "host": f.request.pretty_host,
        "path": f.request.path,
        "http_version": f.request.http_version,
        "req_headers": redact(f.request.headers),
        "req_body": f.request.get_text(strict=False)[:20000] if f.request.content else None,
        "status": f.response.status_code if f.response else None,
        "resp_headers": redact(f.response.headers) if f.response else None,
        "resp_body": (f.response.get_text(strict=False) or "")[:200000] if f.response else None,
    }
    with open(OUT, "a") as fh:
        fh.write(json.dumps(entry) + "\n")

def request(flow: http.HTTPFlow):
    record(flow, "request")

def response(flow: http.HTTPFlow):
    record(flow, "response")
