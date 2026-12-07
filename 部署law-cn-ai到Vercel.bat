@echo off
chcp 65001 >nul
setlocal

rem 本地目录直传 Vercel 生产环境（包含未提交的改动），无需 git push
set "PROJECT=law-cn-ai"
set "TEAM=haolixus-projects"
set "SITE=C:\Users\Administrator\.copilot\repos\copilot-worktrees\haolixu_law-cn-ai\haolixu-fictional-garbanzo"

if not exist "%SITE%\package.json" (
  echo [错误] 找不到项目目录: %SITE%
  goto :failed
)

set "PATH=C:\Users\Administrator\AppData\Roaming\tokeny\runtimes\node;%PATH%"
set "VC=%LOCALAPPDATA%\npm-cache\_npx\69f9afb961c37556\node_modules\vercel\dist\vc.js"
set "USE_CACHE=0"
if exist "%VC%" set "USE_CACHE=1"

pushd "%SITE%"
if errorlevel 1 (
  echo [错误] 无法进入项目目录
  goto :failed
)

call :runvc whoami >nul 2>&1
if errorlevel 1 (
  echo 未登录 Vercel，开始在浏览器里授权登录...
  call :runvc login
  if errorlevel 1 (
    echo [错误] Vercel 登录失败
    popd
    goto :failed
  )
)

if not exist ".vercel\project.json" (
  echo 正在关联项目 %TEAM%/%PROJECT% ...
  call :runvc link --yes --project %PROJECT% --scope %TEAM%
  if errorlevel 1 (
    echo [错误] 关联项目失败
    popd
    goto :failed
  )
)

echo.
echo 正在部署到生产环境，构建约 5-8 分钟，请勿关闭窗口...
echo.
call :runvc deploy --prod --yes
if errorlevel 1 (
  echo.
  echo [错误] 部署失败，请把上面最后几行报错截图发出来。
  popd
  goto :failed
)

popd
echo.
echo [成功] 部署完成
echo 访问地址: https://law.badlive.cn
pause
exit /b 0

:failed
echo.
pause
exit /b 1

:runvc
if "%USE_CACHE%"=="1" (
  node "%VC%" %*
) else (
  npx --yes vercel %*
)
exit /b %errorlevel%