FROM busybox:1.36
# PLAIN_VAR and SECRET_VAR arrive as build args (only declared ones are sent) and as the container's environment.
ARG PLAIN_VAR
ARG SECRET_VAR
# The build prints both on purpose: the plain one must show in the build log, the secret one must be masked there.
RUN echo "build sees plain: $PLAIN_VAR" && echo "build sees secret: $SECRET_VAR"
RUN mkdir /www && echo '{"ok":true}' > /www/health && echo ok > /www/index.html
ENV PORT=8080
EXPOSE 8080
# Run time: write what the container's environment holds, then serve it at /plain and /secret.
CMD ["sh", "-c", "echo \"$PLAIN_VAR\" > /www/plain; echo \"$SECRET_VAR\" > /www/secret; echo \"run sees plain: $PLAIN_VAR\"; echo \"run sees secret: $SECRET_VAR\"; exec httpd -f -p ${PORT} -h /www"]
