#!/bin/bash
# =====================================================================
#  AI Production Lab — публікація оновлень сайту (macOS)
#
#  ЯК КОРИСТУВАТИСЯ
#  1. Змініть index.html (або будь-які інші файли в цій папці).
#  2. Двічі клікніть цей файл. Зміни підуть на GitHub, а Cloudflare Pages
#     сам оновить сайт приблизно за 1–2 хвилини.
#
#  ПЕРШИЙ ЗАПУСК
#  macOS може заблокувати файл, бо він завантажений з інтернету:
#  клацніть по ньому правою кнопкою → «Відкрити» → «Відкрити».
#  Далі скрипт один раз запитає адресу вашого репозиторію на GitHub
#  (https://github.com/ЛОГІН/euromegas-demo.git) і запам’ятає її.
#
#  АВТОРИЗАЦІЯ НА GITHUB
#  GitHub не приймає звичайний пароль. Коли Git спитає пароль, вставте
#  «персональний токен»: github.com → Settings → Developer settings →
#  Personal access tokens → Tokens (classic) → Generate new token →
#  позначте «repo» → скопіюйте токен. Mac збереже його в «Зв’язці ключів»,
#  і наступного разу питати не буде.
# =====================================================================

# Працюємо в папці, де лежить цей файл
cd "$(dirname "$0")" || exit 1

pause_and_exit() {
  echo
  read -n 1 -s -r -p "Натисніть будь-яку клавішу, щоб закрити вікно..."
  echo
  exit "${1:-0}"
}

echo "=== AI Production Lab: публікація оновлень ==="
echo

# 1. Перевіряємо, що проєкт на місці
if [ ! -f "index.html" ] || [ ! -f "functions/api/order.js" ]; then
  echo "ПОМИЛКА: у цій папці немає index.html або functions/api/order.js."
  echo "Запускайте скрипт із розпакованої папки проєкту, не переносячи його окремо від файлів."
  pause_and_exit 1
fi

# 2. Перевіряємо, що встановлено Git
if ! command -v git >/dev/null 2>&1; then
  echo "Git ще не встановлено. Зараз macOS запропонує встановити інструменти розробника."
  echo "Погодьтесь, дочекайтесь завершення (10–20 хв) і запустіть цей файл знову."
  xcode-select --install 2>/dev/null
  pause_and_exit 1
fi

# 3. Перший запуск: створюємо репозиторій і підключаємо GitHub
if [ ! -d ".git" ]; then
  echo "Перший запуск: готуємо репозиторій."
  git init -b main >/dev/null 2>&1 || { git init >/dev/null 2>&1; git checkout -b main >/dev/null 2>&1; }
fi

if ! git remote get-url origin >/dev/null 2>&1; then
  echo "Створіть на github.com порожній репозиторій (New repository, без README),"
  echo "скопіюйте його адресу (кнопка Code → HTTPS) і вставте сюди."
  echo
  read -r -p "Адреса репозиторію: " REPO_URL
  case "$REPO_URL" in
    https://github.com/*) ;;
    *) echo "Адреса має починатися з https://github.com/"; pause_and_exit 1 ;;
  esac
  git remote add origin "$REPO_URL"
fi

# 4. Ім’я та пошта автора комітів (потрібні Git один раз)
if [ -z "$(git config user.name)" ]; then
  read -r -p "Ваше ім’я для підпису змін (наприклад, Юрій): " GIT_NAME
  git config user.name "${GIT_NAME:-AI Production Lab}"
fi
if [ -z "$(git config user.email)" ]; then
  read -r -p "Ваш email для підпису змін: " GIT_MAIL
  git config user.email "${GIT_MAIL:-euromegastaff@gmail.com}"
fi

# Щоб пароль-токен запам’ятовувався в «Зв’язці ключів» macOS
if [ -z "$(git config --global credential.helper)" ]; then
  git config --global credential.helper osxkeychain
fi

# Службові файли macOS не публікуємо
if [ ! -f ".gitignore" ]; then
  printf ".DS_Store\n*.zip\n" > .gitignore
fi

# 5. Фіксуємо зміни
git add -A
if git diff --cached --quiet; then
  echo "Нових змін немає — публікувати нічого."
  pause_and_exit 0
fi

read -r -p "Коротко опишіть зміну (Enter — пропустити): " NOTE
MSG="Оновлення сайту $(date '+%Y-%m-%d %H:%M')"
[ -n "$NOTE" ] && MSG="$MSG — $NOTE"
git commit -m "$MSG" >/dev/null

# 6. Відправляємо на GitHub
echo
echo "Відправляємо на GitHub..."
if ! git push -u origin main; then
  echo
  echo "Звичайна відправка не вдалася. Пробуємо підтягнути зміни з GitHub і повторити..."
  if git pull --rebase origin main && git push -u origin main; then
    :
  else
    echo
    echo "НЕ ВДАЛОСЯ відправити. Найчастіші причини:"
    echo " - неправильна адреса репозиторію (перевірте: git remote -v);"
    echo " - замість токена введено звичайний пароль;"
    echo " - немає інтернету."
    echo "Ваші зміни збережено на комп’ютері, нічого не втрачено."
    pause_and_exit 1
  fi
fi

echo
echo "ГОТОВО. Cloudflare Pages оновить сайт за 1–2 хвилини."
pause_and_exit 0
