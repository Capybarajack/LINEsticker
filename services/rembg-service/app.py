from fastapi import FastAPI, UploadFile, File, HTTPException
from fastapi.responses import Response
from rembg import remove

app = FastAPI(title="rembg-service", version="0.1.0")


@app.get("/health")
def health():
    return {"status": "ok", "service": "rembg-service"}


@app.get("/ready")
def ready():
    return {"status": "ready"}


@app.post("/remove-bg")
async def remove_bg(file: UploadFile = File(...)):
    input_bytes = await file.read()
    if not input_bytes:
        raise HTTPException(status_code=400, detail="empty file")

    try:
        output_bytes = remove(input_bytes)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"remove-bg failed: {exc}") from exc

    return Response(content=output_bytes, media_type="image/png")
