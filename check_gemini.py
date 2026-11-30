import json
import os
import time
import urllib.error
import urllib.request

from dotenv import load_dotenv

load_dotenv()
key = os.getenv("GEMINI_API_KEY")
model = os.getenv("GEMINI_MODEL")
url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
body = json.dumps({"contents": [{"parts": [{"text": "Say hello in five words."}]}]}).encode()
request = urllib.request.Request(
    url, data=body, headers={"Content-Type": "application/json", "x-goog-api-key": key}
)

start = time.time()
try:
    response = urllib.request.urlopen(request, timeout=120)
    answer = json.loads(response.read())["candidates"][0]["content"]["parts"][0]["text"]
    print("OK, status", response.status, "in", round(time.time() - start, 1), "seconds")
    print("Reply:", answer.strip()[:100])
except urllib.error.HTTPError as error:
    print("HTTP error", error.code, "after", round(time.time() - start, 1), "seconds")
except Exception as error:
    print(type(error).__name__, "after", round(time.time() - start, 1), "seconds")