import base64
import io
import json
import sys
import time
import wave
import numpy as np
from faster_whisper import WhisperModel

# Keep a single CPU model loaded between utterances.
model = WhisperModel('small', device='cpu', compute_type='int8', cpu_threads=6)
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    try:
        request = json.loads(line)
        start = time.monotonic()
        with wave.open(io.BytesIO(base64.b64decode(request['audio'], validate=True)), 'rb') as wav:
            if wav.getnchannels() != 1 or wav.getsampwidth() != 2 or wav.getframerate() != 16000:
                raise ValueError('Ожидается WAV 16 кГц, моно, 16 бит')
            audio = np.frombuffer(wav.readframes(wav.getnframes()), dtype='<i2').astype(np.float32) / 32768.0
        segments, info = model.transcribe(audio, language='ru', beam_size=5, condition_on_previous_text=False)
        text = ' '.join(segment.text.strip() for segment in segments).strip()
        result = {'id': request['id'], 'text': text, 'seconds': round(time.monotonic() - start, 3)}
    except Exception as exc:
        result = {'id': request.get('id') if 'request' in locals() else None, 'error': str(exc)}
    print(json.dumps(result, ensure_ascii=False), flush=True)
