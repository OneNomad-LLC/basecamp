FROM busybox:1.36
RUN mkdir /www && echo "fixture dockerfile" > /www/index.html && echo '{"ok":true}' > /www/health
ENV PORT=8080
EXPOSE 8080
CMD ["sh", "-c", "exec httpd -f -p ${PORT} -h /www"]
