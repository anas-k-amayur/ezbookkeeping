import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// A synthetic 2 x 2 JPEG without EXIF.
export const receiptJpeg = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAABv/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AIaAOlr/2Q==';

const adminToken = 'test-harness-google-oauth-token';
const driveFolderMimeType = 'application/vnd.google-apps.folder';
const signedBytes = bytes => [...bytes].map(byte => byte > 127 ? byte - 256 : byte);

export function createReceiptDriveMock(ownerEmail) {
  const files = new Map();
  const reserved = new Set();
  const counts = { reserved: 0, created: 0, inspected: 0, permissions: 0, downloaded: 0, trashed: 0 };
  let nextId = 0;
  let loseCreateResponse = false;
  let failTrash = false;

  function freshId() {
    return 'mock_drive_file_' + String(++nextId).padStart(15, '0');
  }

  function lookup(id) {
    if (!files.has(id)) {
      throw new Error('GoogleJsonResponseException: File not found: ' + id);
    }
    return files.get(id);
  }

  function metadata(file) {
    return structuredClone(file.fields);
  }

  function generateIds({ count = 1 } = {}) {
    counts.reserved += count;
    const ids = Array.from({ length: count }, freshId);
    for (const id of ids) {
      reserved.add(id);
    }
    return { ids, space: 'drive' };
  }

  function create(properties, blob) {
    const id = properties.id || freshId();
    if (properties.id) {
      assert.ok(reserved.has(id), 'Use a Drive-generated ID for idempotent upload');
    }
    if (files.has(id)) {
      throw new Error('GoogleJsonResponseException: The specified ID already exists.');
    }
    for (const parent of properties.parents || []) {
      assert.equal(lookup(parent).fields.mimeType, driveFolderMimeType);
    }
    const bytes = blob ? Buffer.from(blob.getBytes()) : null;
    const mimeType = properties.mimeType || blob?.getContentType();
    assert.ok(bytes || mimeType === driveFolderMimeType, 'A receipt create must include media');
    const file = {
      bytes,
      permissions: [{ id: 'mock-owner-permission', type: 'user', role: 'owner', emailAddress: ownerEmail }],
      fields: {
        ...structuredClone(properties),
        id,
        mimeType,
        trashed: false,
        ownedByMe: true,
        owners: [{ emailAddress: ownerEmail, me: true, permissionId: 'mock-owner-permission' }],
        ...(bytes ? {
          size: String(bytes.length),
          md5Checksum: createHash('md5').update(bytes).digest('hex'),
          sha256Checksum: createHash('sha256').update(bytes).digest('hex'),
        } : {})
      }
    };
    files.set(id, file);
    counts.created++;
    if (loseCreateResponse && bytes) {
      loseCreateResponse = false;
      throw new Error('Test Drive response was lost after creating the file.');
    }
    return metadata(file);
  }

  function update(properties, id) {
    const file = lookup(id);
    assert.deepEqual({ ...properties }, { trashed: true }, 'Only trash updates are needed');
    if (failTrash) {
      failTrash = false;
      throw new Error('Drive unavailable while trying to trash.');
    }
    file.fields.trashed = true;
    counts.trashed++;
    return metadata(file);
  }

  function fetch(url, options) {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://www.googleapis.com');
    assert.equal(parsed.search, '?alt=media');
    const match = /^\/drive\/v3\/files\/([^/]+)$/.exec(parsed.pathname);
    assert.ok(match, 'Use the fixed Drive v3 media endpoint');
    assert.equal((options.method || 'get').toLowerCase(), 'get');
    assert.equal(options.headers.Authorization, 'Bearer ' + adminToken);
    assert.equal(options.followRedirects, false, 'Do not forward OAuth to redirects');
    const file = lookup(decodeURIComponent(match[1]));
    assert.ok(file.bytes && !file.fields.trashed);
    assert.equal(options.headers.Range, 'bytes=0-' + (file.bytes.length - 1), 'Bound each preview to the known file size');
    counts.downloaded++;
    return {
      getResponseCode: () => 200,
      getContent: () => signedBytes(file.bytes),
      getBlob: () => mockBlob(file.bytes, file.fields.mimeType, file.fields.name),
      getHeaders: () => ({ 'Content-Type': file.fields.mimeType, 'Content-Length': String(file.bytes.length) })
    };
  }

  return {
    globals: {
      Drive: {
        Files: {
          generateIds,
          create,
          update,
          get: id => {
            counts.inspected++;
            return metadata(lookup(id));
          }
        },
        Permissions: {
          list: id => {
            counts.permissions++;
            return { permissions: structuredClone(lookup(id).permissions) };
          }
        }
      },
      ScriptApp: { getOAuthToken: () => adminToken },
      UrlFetchApp: { fetch }
    },
    stats: () => ({ ...counts }),
    file: id => metadata(lookup(id)),
    files: () => [...files.values()].map(metadata),
    setParents: (id, parents) => { lookup(id).fields.parents = [...parents]; },
    share: (id, permission) => lookup(id).permissions.push({ id: 'mock-extra-permission', ...permission }),
    unshare: id => { lookup(id).permissions = lookup(id).permissions.slice(0, 1); },
    loseNextCreateResponse: () => { loseCreateResponse = true; },
    failNextTrash: () => { failTrash = true; }
  };
}

export function mockBlob(data, contentType, name) {
  const bytes = Buffer.from(data);
  return {
    getBytes: () => signedBytes(bytes),
    getContentType: () => contentType,
    getName: () => name
  };
}
