// IndexedDB stores File objects alongside the form values, without uploading
// unfinished campaign assets to the public campaign endpoints.
const CampaignDrafts = (() => {
  function transaction(mode, run) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('kmedicare-campaign-drafts', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('drafts');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        try {
          const tx = db.transaction('drafts', mode);
          tx.onabort = () => reject(tx.error);
          const result = run(tx.objectStore('drafts'));
          tx.oncomplete = () => resolve(result.result);
        } catch (error) {
          reject(error);
        } finally {
          db.close();
        }
      };
    });
  }

  // FormData skips disabled language panels and unchecked boxes.
  function capture(form) {
    const fields = {};
    for (const input of form.querySelectorAll('input[name],textarea[name],select[name]')) {
      if (input.type === 'checkbox') {
        const checked = fields[input.name] ??= [];
        if (input.checked) checked.push(input.value);
      } else if (input.type === 'file') {
        fields[input.name] = Array.from(input.files);
      } else {
        fields[input.name] = input.value;
      }
    }
    return fields;
  }

  function restore(container, fields) {
    for (const input of container.querySelectorAll('input[name],textarea[name],select[name]')) {
      const value = fields[input.name];
      if (value === undefined) continue;
      if (input.type === 'checkbox') {
        input.checked = value.includes(input.value);
      } else if (input.type === 'file') {
        const transfer = new DataTransfer();
        for (const file of value) transfer.items.add(file);
        input.files = transfer.files;
      } else {
        input.value = value;
      }
    }
  }

  return {
    capture, restore,
    load: key => transaction('readonly', store => store.get(key)),
    save: (key, draft) => transaction('readwrite', store => store.put(draft, key)),
    // A newer save in another tab must survive a successful submission.
    remove: (key, savedAt) => transaction('readwrite', store => {
      const read = store.get(key);
      read.onsuccess = () => {
        if (read.result?.savedAt === savedAt) store.delete(key);
      };
      return read;
    }),
  };
})();
