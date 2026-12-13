# H5 self-hosted image of the API (build context: repository root, see deploy/compose.yaml).
# Restores with the committed lock files, publishes Release and runs as the non-root "app" user.
FROM mcr.microsoft.com/dotnet/sdk:10.0.405@sha256:aff8e56307cc2389d1b07d60a2d9512402361d445be6e24630e1edf89ae50bcd AS build
WORKDIR /src
COPY global.json ./
COPY apps/api/Core/Core.csproj apps/api/Core/packages.lock.json apps/api/Core/
COPY apps/api/Host/Host.csproj apps/api/Host/packages.lock.json apps/api/Host/
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
RUN dotnet restore apps/api/Host --locked-mode
COPY apps/api/Core apps/api/Core
COPY apps/api/Host apps/api/Host
RUN dotnet publish apps/api/Host -c Release --no-restore -o /app

FROM mcr.microsoft.com/dotnet/aspnet:10.0@sha256:e4f02c02f087efd118ac2d279306df7ef2c686945dd9e42e53a5666564830cd7
WORKDIR /app
COPY --from=build /app .
ENV ASPNETCORE_HTTP_PORTS=8080 DOTNET_gcServer=0
USER app
EXPOSE 8080
HEALTHCHECK --interval=5s --timeout=3s --retries=20 CMD ["dotnet", "Host.dll", "--healthcheck"]
ENTRYPOINT ["dotnet", "Host.dll"]
