(function () {
  // Защита от повторной инициализации скрипта
  if (window.__euromegasCombinedPatchLoaded) return;
  window.__euromegasCombinedPatchLoaded = true;

  // Флаг повтора одного трека (по умолчанию выключен — переход по списку)
  let loopSingleTrack = false;

  // Загрузка сохранённого режима повтора трека из localStorage
  function loadSavedLoopState() {
    try {
      const saved = localStorage.getItem('euromegas_loop_single_track');
      if (saved === 'true' || saved === 'false') {
        loopSingleTrack = saved === 'true';
      }
    } catch (_) {}
  }

  // Сохранение режима повтора трека в localStorage
  function persistLoopState() {
    try {
      localStorage.setItem('euromegas_loop_single_track', String(Boolean(loopSingleTrack)));
    } catch (_) {}
  }

  // Обновление внешнего вида и текста кнопки «Повтор 1 трека»
  function renderLoopSingleButton() {
    const btn = document.getElementById('btn-loop-single');
    if (!btn) return;
    btn.setAttribute('aria-pressed', String(Boolean(loopSingleTrack)));
    if (loopSingleTrack) {
      btn.textContent = '🔂 Повтор 1 трека: ВКЛ';
      btn.className =
        'px-3 py-1.5 rounded-xl border border-amber-500/60 bg-amber-200/90 text-stone-900 text-xs font-extrabold cursor-pointer transition';
    } else {
      btn.textContent = '➡️ Переход по списку';
      btn.className =
        'px-3 py-1.5 rounded-xl border border-stone-300 bg-white/85 text-stone-800 text-xs font-extrabold cursor-pointer transition';
    }
  }

  // Переключение между повтором одного трека и переходом по плейлисту
  async function toggleLoopSingleTrack() {
    loopSingleTrack = !loopSingleTrack;
    persistLoopState();
    renderLoopSingleButton();

    if (typeof window.loopSingleTrack !== 'undefined') {
      window.loopSingleTrack = loopSingleTrack;
    }

    if (typeof isEditorMode !== 'undefined' && isEditorMode && typeof saveEditorConfigToStorage === 'function') {
      try {
        await saveEditorConfigToStorage();
      } catch (_) {}
    }
  }

  window.toggleLoopSingleTrack = toggleLoopSingleTrack;
  window.renderLoopSingleButton = renderLoopSingleButton;

  // Добавление кнопки переключателя повтора трека в плеер, если её ещё нет
  function ensureLoopButtonInPlayer() {
    if (document.getElementById('btn-loop-single')) {
      renderLoopSingleButton();
      return;
    }

    const volSlider =
      document.getElementById('audio-vol-slider') ||
      document.querySelector('input[type="range"][id*="vol"], input[type="range"][id*="volume"]');

    const btn = document.createElement('button');
    btn.id = 'btn-loop-single';
    btn.type = 'button';
    btn.setAttribute('aria-pressed', 'false');
    btn.addEventListener('click', toggleLoopSingleTrack);

    if (volSlider && volSlider.parentElement) {
      const container = volSlider.closest('.flex') || volSlider.parentElement;
      container.appendChild(btn);
    } else {
      const audioEl = document.querySelector('audio');
      if (audioEl && audioEl.parentElement) {
        audioEl.parentElement.appendChild(btn);
      }
    }

    renderLoopSingleButton();
  }

  // Вывод статуса публикации на верхней плашке с глобусом
  function setTopPublishStatus(msg, isError) {
    const el = document.getElementById('top-publish-status');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden', 'text-emerald-800', 'text-rose-700', 'text-stone-800');
    el.classList.add(isError ? 'text-rose-700' : 'text-emerald-800');
  }

  // Отправка сборки на сервер через верхнюю плашку с глобусом
  async function handleTopPublishClick() {
    const topInput = document.getElementById('top-publish-secret-key');
    const legacyInput =
      document.getElementById('pub-owner-key') ||
      document.getElementById('publish-secret-key') ||
      document.getElementById('owner-secret-key');

    const secretKey = (topInput && topInput.value.trim()) || (legacyInput && legacyInput.value.trim()) || '';
    if (!secretKey) {
      setTopPublishStatus('Введіть OWNER_SECRET_KEY перед публікацією.', true);
      if (topInput) topInput.focus();
      return;
    }

    if (legacyInput) {
      legacyInput.value = secretKey;
      legacyInput.dispatchEvent(new Event('input', { bubbles: true }));
    }

    persistLoopState();
    setTopPublishStatus('Публікую збірку на сервер...', false);

    try {
      if (typeof publishSiteConfig === 'function') {
        await publishSiteConfig(secretKey);
        setTopPublishStatus('Готово! Збірку опубліковано для всіх відвідувачів.', false);
        return;
      }

      const basePayload =
        typeof buildPublishPayload === 'function'
          ? buildPublishPayload()
          : typeof collectEditorConfig === 'function'
            ? collectEditorConfig()
            : {};

      const payload = Object.assign({}, basePayload, {
        loopSingleTrack: Boolean(loopSingleTrack)
      });

      const res = await fetch('/api/publish', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Owner-Key': secretKey
        },
        body: JSON.stringify(payload)
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Помилка публікації: ' + res.status);
      }

      setTopPublishStatus('Готово! Збірку опубліковано для всіх відвідувачів.', false);
    } catch (err) {
      setTopPublishStatus('Помилка: ' + (err && err.message ? err.message : 'не вдалося опублікувати'), true);
    }
  }

  window.handleTopPublishClick = handleTopPublishClick;

  // Поиск контейнера панели редактора на странице
  function findEditorPanel() {
    const direct =
      document.getElementById('editor-panel') ||
      document.querySelector('[data-editor-panel]') ||
      document.querySelector('.editor-panel');
    if (direct) return direct;

    const candidates = Array.from(document.querySelectorAll('section, div, aside'));
    for (const el of candidates) {
      const txt = el.textContent || '';
      if (txt.includes('Зберегти збірку') && txt.includes('Вийти з редактора')) {
        return el;
      }
    }
    return null;
  }

  // Вставка заметной плашки публикации с глобусом в начало панели редактора
  function ensureTopPublishBar() {
    if (document.getElementById('top-publish-bar')) return;

    const panel = findEditorPanel();
    if (!panel) return;

    const bar = document.createElement('div');
    bar.id = 'top-publish-bar';
    bar.className =
      'mb-4 p-3.5 rounded-2xl border border-amber-400/60 bg-amber-100 text-stone-900 shadow-sm flex flex-wrap items-center justify-between gap-3';
    bar.innerHTML = `
      <div class="flex items-center gap-2.5 min-w-[220px]">
        <span class="text-2xl leading-none" aria-hidden="true">🌐</span>
        <div>
          <div class="text-sm font-extrabold text-stone-900">Публікація збірки для всіх відвідувачів</div>
          <div class="text-xs text-stone-700">Оновлює фото, Reels, музику та налаштування на сайті</div>
        </div>
      </div>

      <div class="flex flex-wrap items-center gap-2 flex-1 sm:flex-initial justify-end">
        <input
          id="top-publish-secret-key"
          type="password"
          autocomplete="off"
          placeholder="OWNER_SECRET_KEY"
          class="px-3 py-2 rounded-xl border border-stone-300 bg-white text-stone-900 text-xs font-medium w-44 sm:w-52 focus:outline-none focus:ring-2 focus:ring-amber-500"
        />
        <button
          id="btn-top-publish"
          type="button"
          onclick="handleTopPublishClick()"
          class="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold shadow-sm cursor-pointer transition flex items-center gap-1.5"
        >
          <span>🌐</span>
          <span>Опублікувати для всіх</span>
        </button>
      </div>

      <div id="top-publish-status" class="w-full text-xs font-semibold text-stone-800 hidden"></div>
    `;

    panel.insertBefore(bar, panel.firstChild);
  }

  // Перехват окончания трека для зацикливания одного трека при включённой опции
  function bindAudioEndedGuard() {
    const audioEl =
      typeof audioPlayer !== 'undefined' && audioPlayer
        ? audioPlayer
        : document.querySelector('audio');
    if (!audioEl || audioEl.__loopSingleBound) return;

    audioEl.__loopSingleBound = true;
    audioEl.addEventListener(
      'ended',
      function (event) {
        if (!loopSingleTrack) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        audioEl.currentTime = 0;
        audioEl.play().catch(() => {});
      },
      true
    );
  }

  // Инициализация всех элементов обновления
  function initPatch() {
    loadSavedLoopState();
    ensureTopPublishBar();
    ensureLoopButtonInPlayer();
    bindAudioEndedGuard();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initPatch);
  } else {
    initPatch();
  }

  // Наблюдение за DOM для динамически появляющегося редактора или плеера
  const observer = new MutationObserver(() => {
    ensureTopPublishBar();
    ensureLoopButtonInPlayer();
    bindAudioEndedGuard();
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
})();