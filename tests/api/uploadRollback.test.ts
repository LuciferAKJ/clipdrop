
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRaw: vi.fn().mockResolvedValue([{ count: 1 }]),
    rateLimitBucket: {
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    share: {
      create: vi.fn(),
      delete: vi.fn(),
      updateMany: vi.fn(),
      count: vi.fn(),
      findUnique: vi.fn(),
    },
    file: {
      create: vi.fn(),
    },
  },
}));

vi.mock("@/lib/cloudinary", () => ({
  uploadToCloudinary: vi.fn(),
  deleteFromCloudinary: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({
  auth: vi.fn().mockResolvedValue({ userId: null }),
}));

vi.mock("@/lib/codeGen", () => ({
  generateUniqueCode: vi.fn().mockResolvedValue("TEST99"),
}));

import { POST } from "@/app/api/upload/route";
import { prisma } from "@/lib/prisma";
import { uploadToCloudinary, deleteFromCloudinary } from "@/lib/cloudinary";

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52,
]);

const VALID_PDF_BYTES = Buffer.from("%PDF-1.4\n%sample\n");

function makeUploadReq(formData: FormData, ip = "198.51.100.11") {
  const headers = new Headers();
  headers.set("content-type", "multipart/form-data");
  headers.set("x-real-ip", ip);
  headers.set("host", "localhost");
  headers.set("origin", "http://localhost");

  return {
    url: "http://localhost/api/upload",
    headers,
    formData: vi.fn().mockResolvedValue(formData),
    json: vi.fn().mockRejectedValue(new Error("Not JSON")),
  } as unknown as NextRequest;
}

describe("Upload Pre-validation & Rollback (app/api/upload)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (prisma.share.count as any).mockResolvedValue(0);
    (prisma.rateLimitBucket.createMany as any).mockResolvedValue({ count: 1 });
    (prisma.rateLimitBucket.updateMany as any).mockResolvedValue({ count: 1 });
  });

  it("returns 429 when the shared upload rate limit is exhausted", async () => {
    (prisma.rateLimitBucket.updateMany as any)
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 0 });

    const res = await POST(makeUploadReq(new FormData(), "198.51.100.19"));

    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining("Too many uploads"),
    });
    expect(prisma.share.create).not.toHaveBeenCalled();
    expect(uploadToCloudinary).not.toHaveBeenCalled();
  });

  it("returns 429 when the upload rate limit is exhausted", async () => {
    // PR #33 still uses the existing share-count upload limiter. PR #34
    // replaces this with the persistent PostgreSQL bucket implementation.
    (prisma.share.count as any).mockResolvedValueOnce(10);

    const res = await POST(makeUploadReq(new FormData(), "198.51.100.19"));

    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining("Too many uploads"),
    });
    expect(prisma.share.create).not.toHaveBeenCalled();
    expect(uploadToCloudinary).not.toHaveBeenCalled();
  });

  it("F. multi-file upload rejects upfront if any file fails validation without touching Cloudinary or DB", async () => {
    const validFile = new File([new Uint8Array(VALID_PNG_BYTES)], "photo.png", {
      type: "image/png",
    });

    // Disallowed executable mime type
    const invalidFile = new File(["malware"], "script.exe", {
      type: "application/x-msdownload",
    });

    const formData = new FormData();
    formData.append("files", validFile);
    formData.append("files", invalidFile);

    const req = makeUploadReq(formData, "198.51.100.11");

    const res = await POST(req);
    expect(res.status).toBe(400);

    const json = await res.json();
    expect(json.error).toMatch(/This file type is not allowed/);

    // Verify ZERO Cloudinary uploads and ZERO database creations took place
    expect(uploadToCloudinary).not.toHaveBeenCalled();
    expect(prisma.share.create).not.toHaveBeenCalled();
  });

  it("G. multi-file upload performs complete rollback if Cloudinary upload fails midway", async () => {
    const file1 = new File([new Uint8Array(VALID_PDF_BYTES)], "doc1.pdf", {
      type: "application/pdf",
    });
    const file2 = new File([new Uint8Array(VALID_PDF_BYTES)], "doc2.pdf", {
      type: "application/pdf",
    });

    const formData = new FormData();
    formData.append("files", file1);
    formData.append("files", file2);

    const mockShare = { id: "share-temp-id", code: "TEST99" };
    (prisma.share.create as any).mockResolvedValue(mockShare);
    (prisma.file.create as any).mockResolvedValue({});
    (prisma.share.delete as any).mockResolvedValue({});
    (deleteFromCloudinary as any).mockResolvedValue({});

    // File 1 succeeds, File 2 fails
    (uploadToCloudinary as any)
      .mockResolvedValueOnce({
        url: "https://res.cloudinary.com/demo/raw/upload/clipdrop/uuid-doc1.pdf",
        publicId: "clipdrop/uuid-doc1.pdf",
      })
      .mockRejectedValueOnce(new Error("Cloudinary connection reset"));

    const req = makeUploadReq(formData, "198.51.100.12");

    const res = await POST(req);
    expect(res.status).toBe(500);

    const json = await res.json();
    expect(json.error).toBe("Upload failed. Please try again.");

    // Rollback verification:
    // 1. File 1 was cleaned up from Cloudinary
    expect(deleteFromCloudinary).toHaveBeenCalledWith(
      "clipdrop/uuid-doc1.pdf",
      "application/pdf",
    );

    // 2. Created Share was deleted from DB (cascading any File rows)
    expect(prisma.share.delete).toHaveBeenCalledWith({
      where: { id: "share-temp-id" },
    });
  });

  it("H. preserves the share and file reference when Cloudinary rollback fails", async () => {
    const file1 = new File([new Uint8Array(VALID_PDF_BYTES)], "doc1.pdf", {
      type: "application/pdf",
    });
    const file2 = new File([new Uint8Array(VALID_PDF_BYTES)], "doc2.pdf", {
      type: "application/pdf",
    });

    const formData = new FormData();
    formData.append("files", file1);
    formData.append("files", file2);

    (prisma.share.create as any).mockResolvedValue({
      id: "share-cleanup-pending",
      code: "TEST99",
    });
    (prisma.file.create as any).mockResolvedValue({});

    (uploadToCloudinary as any)
      .mockResolvedValueOnce({
        url: "https://res.cloudinary.com/demo/raw/upload/clipdrop/asset.pdf",
        publicId: "clipdrop/asset.pdf",
      })
      .mockRejectedValueOnce(new Error("Cloudinary upload failed midway"));

    (deleteFromCloudinary as any).mockRejectedValue(
      new Error("Cloudinary temporarily unavailable"),
    );

    (prisma.share.updateMany as any).mockResolvedValue({ count: 1 });

    const res = await POST(makeUploadReq(formData, "198.51.100.14"));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "Upload failed. Please try again.",
    });

    // The first asset has one persisted cleanup reference; the second upload failed.
    expect(prisma.file.create).toHaveBeenCalledTimes(1);
    expect(prisma.share.delete).not.toHaveBeenCalled();

    expect(prisma.share.updateMany).toHaveBeenCalledWith({
      where: { id: "share-cleanup-pending" },
      data: {
        consumedAt: expect.any(Date),
        expiresAt: expect.any(Date),
      },
    });

    expect(deleteFromCloudinary).toHaveBeenCalledWith(
      "clipdrop/asset.pdf",
      "application/pdf",
    );
  });

  it("I. legitimate multi-file upload creates share and files successfully", async () => {
    const file1 = new File([new Uint8Array(VALID_PNG_BYTES)], "photo.png", {
      type: "image/png",
    });
    const file2 = new File(["valid text note"], "doc.txt", {
      type: "text/plain",
    });

    const formData = new FormData();
    formData.append("files", file1);
    formData.append("files", file2);
    formData.append("text", "Optional note");

    const mockShare = { id: "share-success", code: "TEST99" };
    (prisma.share.create as any).mockResolvedValue(mockShare);
    (prisma.file.create as any).mockResolvedValue({});

    (uploadToCloudinary as any)
      .mockResolvedValueOnce({
        url: "https://res.cloudinary.com/demo/image/upload/clipdrop/uuid-photo.png",
        publicId: "clipdrop/uuid-photo",
      })
      .mockResolvedValueOnce({
        url: "https://res.cloudinary.com/demo/raw/upload/clipdrop/uuid-doc.txt",
        publicId: "clipdrop/uuid-doc.txt",
      });

    const req = makeUploadReq(formData, "198.51.100.13");

    const res = await POST(req);
    expect(res.status).toBe(201);

    const json = await res.json();
    expect(json.code).toBe("TEST99");

    expect(prisma.file.create).toHaveBeenCalledTimes(2);
    expect(deleteFromCloudinary).not.toHaveBeenCalled();
    expect(prisma.share.delete).not.toHaveBeenCalled();
  });
});
