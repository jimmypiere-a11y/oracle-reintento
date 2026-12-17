# oracle-reintento

Pide a Oracle Cloud una máquina gratuita ("Always Free", Ampere A1) cada 10 minutos con GitHub Actions,
hasta conseguirla. Luego el horario se desactiva solo.

Las llaves de la cuenta están guardadas como secretos cifrados del repositorio (`OCI_CONFIG`, `OCI_KEY`, `SSH_PUB`);
no forman parte del código.
