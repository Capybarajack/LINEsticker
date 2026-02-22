from fastapi import FastAPI, UploadFile, File
from fastapi.responses import JSONResponse

app = FastAPI(title="rembg-service", version="0.1.0")


@app.get("/health")
def health():
    return {"status": "ok", "service": "rembg-service"}


@app.get("/ready")
def ready():
    return {"status": "ready"}


@app.post("/remove-bg")
async def remove_bg(file: UploadFile = File(...)):
    # Phase 0 placeholder: wire-compatible endpoint.
    # Real rembg-replicate integration lands in Phase 1.
    return JSONResponse(
        {
            "status": "not-implemented",
            "message": "Phase 0 placeholder endpoint",
            "filename": file.filename,
            "contentType": file.content_type,
        },
        status_code=501,
    )
