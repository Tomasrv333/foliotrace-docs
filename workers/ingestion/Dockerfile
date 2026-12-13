# Ubuntu 24.04 gives the pinned OCR and rendering engines of H2.2 from one archive: Tesseract 5.3
# (spa, eng) for scans and images, LibreOffice Writer (no GUI) for the fixed DOCX view, and the
# fonts that view is rendered with. Their versions are recorded with every published version.
FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      python3 python3-venv tesseract-ocr tesseract-ocr-spa tesseract-ocr-eng \
      libreoffice-writer-nogui fonts-dejavu-core fonts-crosextra-carlito fonts-liberation \
 && rm -rf /var/lib/apt/lists/*
ENV VIRTUAL_ENV=/venv PATH=/venv/bin:$PATH PYTHONDONTWRITEBYTECODE=1 OMP_THREAD_LIMIT=1
WORKDIR /worker
COPY requirements.txt .
RUN python3 -m venv /venv && pip install --no-cache-dir --require-hashes -r requirements.txt
COPY server.py ./
COPY folio ./folio
COPY tests ./tests
CMD ["python", "server.py"]
